import { and, count, desc, eq, gte, isNull, lt, sql, type SQL } from 'drizzle-orm';
import type { createDb } from '#lib/server/db/index.js';
import { apiTokens, emailChangeTokens, users, type User } from '#lib/server/db/schema.js';
import type { EmailSender } from '#lib/server/email/index.js';
import { renderEmailChangeCode } from '#lib/server/email/templates.js';
import { normalizeClientIp } from '#lib/server/http/rate-limit.js';
import { timingSafeEqual } from '#lib/server/http/secret.js';
import { EMAIL_REGEX, normalizeEmail } from './validation';
import { generateCode, hashToken } from './tokens';
import { invalidateOtherSessions } from './session';
import { EMAIL_CHANGE_TTL_MINUTES } from '#lib/email-change.js';

type Db = ReturnType<typeof createDb>;

// Re-exported so `#lib/server/auth/index.js` keeps exposing it; the value lives in the client-safe module.
export { EMAIL_CHANGE_TTL_MINUTES };
const EMAIL_CHANGE_TTL_MS = EMAIL_CHANGE_TTL_MINUTES * 60 * 1000;
const MAX_ATTEMPTS = 5;
// Rate-limit per user, per target address (so multiple accounts can't hammer one inbox) and per IP.
const RATE_WINDOW_MS = 60 * 60 * 1000;
const MAX_REQUESTS_PER_USER = 5;
const MAX_REQUESTS_PER_EMAIL = 5;
const MAX_REQUESTS_PER_IP = 20;

export type EmailChangeRequestResult =
	| { kind: 'sent' }
	| { kind: 'invalid' }
	| { kind: 'unchanged' }
	| { kind: 'taken' }
	| { kind: 'rate_limited' };

export type EmailChangeVerifyResult =
	| { ok: true; newEmail: string; previousEmail: string }
	| { ok: false; reason: 'invalid' | 'expired' | 'too_many_attempts' | 'taken' };

/** Supersedes any live change code for this user so verify never has to disambiguate. */
export async function requestEmailChange(opts: {
	db: Db;
	user: User;
	newEmail: string;
	sender: EmailSender;
	ip?: string | null;
}): Promise<EmailChangeRequestResult> {
	const newEmail = normalizeEmail(opts.newEmail);
	if (!EMAIL_REGEX.test(newEmail)) return { kind: 'invalid' };
	if (newEmail === opts.user.email) return { kind: 'unchanged' };

	const ip = normalizeClientIp(opts.ip);
	const since = new Date(Date.now() - RATE_WINDOW_MS);
	const countSince = async (where: SQL): Promise<number> => {
		const [{ n }] = await opts.db
			.select({ n: count() })
			.from(emailChangeTokens)
			.where(and(where, gte(emailChangeTokens.createdAt, since)));
		return n;
	};

	if ((await countSince(eq(emailChangeTokens.userId, opts.user.id))) >= MAX_REQUESTS_PER_USER)
		return { kind: 'rate_limited' };
	if ((await countSince(eq(emailChangeTokens.newEmail, newEmail))) >= MAX_REQUESTS_PER_EMAIL)
		return { kind: 'rate_limited' };
	if (ip && (await countSince(eq(emailChangeTokens.requestIp, ip))) >= MAX_REQUESTS_PER_IP)
		return { kind: 'rate_limited' };

	// Check availability after throttling so probing registered emails hits the caller's rate limit.
	const taken = (
		await opts.db.select({ id: users.id }).from(users).where(eq(users.email, newEmail)).limit(1)
	).at(0);
	if (taken) return { kind: 'taken' };

	await opts.db
		.update(emailChangeTokens)
		.set({ consumedAt: new Date() })
		.where(and(eq(emailChangeTokens.userId, opts.user.id), isNull(emailChangeTokens.consumedAt)));

	const code = generateCode();
	await opts.db.insert(emailChangeTokens).values({
		userId: opts.user.id,
		newEmail,
		tokenHash: await hashToken(code),
		requestIp: ip,
		expiresAt: new Date(Date.now() + EMAIL_CHANGE_TTL_MS)
	});
	await opts.sender.send({
		to: newEmail,
		subject: 'Confirm your new Marquee email',
		html: renderEmailChangeCode(code, EMAIL_CHANGE_TTL_MINUTES)
	});
	return { kind: 'sent' };
}

export async function verifyEmailChange(opts: {
	db: Db;
	user: User;
	code: string;
	/** Raw session cookie of the device making the change, so it stays signed in. */
	keepSessionToken?: string | null;
}): Promise<EmailChangeVerifyResult> {
	const row = (
		await opts.db
			.select()
			.from(emailChangeTokens)
			.where(
				and(
					eq(emailChangeTokens.userId, opts.user.id),
					isNull(emailChangeTokens.consumedAt),
					lt(emailChangeTokens.attempts, MAX_ATTEMPTS)
				)
			)
			.orderBy(desc(emailChangeTokens.createdAt))
			.limit(1)
	).at(0);

	if (!row) return { ok: false, reason: 'invalid' };
	if (row.expiresAt.getTime() <= Date.now()) return { ok: false, reason: 'expired' };

	if (!(await timingSafeEqual(await hashToken(opts.code), row.tokenHash))) {
		const nowSeconds = Math.floor(Date.now() / 1000);
		// Single atomic increment + lockout so concurrent guesses cannot slip past MAX_ATTEMPTS.
		const incremented = await opts.db
			.update(emailChangeTokens)
			.set({
				attempts: sql`${emailChangeTokens.attempts} + 1`,
				consumedAt: sql`case when ${emailChangeTokens.attempts} + 1 >= ${MAX_ATTEMPTS} then ${nowSeconds} else ${emailChangeTokens.consumedAt} end`
			})
			.where(
				and(
					eq(emailChangeTokens.id, row.id),
					isNull(emailChangeTokens.consumedAt),
					lt(emailChangeTokens.attempts, MAX_ATTEMPTS)
				)
			)
			.returning({ attempts: emailChangeTokens.attempts });
		const attempts = incremented.at(0)?.attempts;
		if (attempts === undefined) return { ok: false, reason: 'too_many_attempts' };
		if (attempts >= MAX_ATTEMPTS) return { ok: false, reason: 'too_many_attempts' };
		return { ok: false, reason: 'invalid' };
	}

	const consumed = await opts.db
		.update(emailChangeTokens)
		.set({ consumedAt: new Date() })
		.where(
			and(
				eq(emailChangeTokens.id, row.id),
				isNull(emailChangeTokens.consumedAt),
				lt(emailChangeTokens.attempts, MAX_ATTEMPTS)
			)
		)
		.returning({ id: emailChangeTokens.id });
	if (consumed.length === 0) return { ok: false, reason: 'invalid' };

	// Re-check uniqueness: the address may have been claimed since the request (users.email is unique).
	const taken = (
		await opts.db.select({ id: users.id }).from(users).where(eq(users.email, row.newEmail)).limit(1)
	).at(0);
	if (taken) return { ok: false, reason: 'taken' };

	const previousEmail = opts.user.email;
	const now = new Date();
	await opts.db.batch([
		opts.db.update(users).set({ email: row.newEmail }).where(eq(users.id, opts.user.id)),
		opts.db
			.update(apiTokens)
			.set({ revokedAt: now })
			.where(and(eq(apiTokens.userId, opts.user.id), isNull(apiTokens.revokedAt)))
	]);

	// Sign-in is keyed on the address, so an email change drops every other session; best-effort, since it's already committed.
	try {
		await invalidateOtherSessions(opts.db, opts.user.id, opts.keepSessionToken ?? null);
	} catch (err) {
		console.error('email change: failed to invalidate other sessions', err);
	}

	return { ok: true, newEmail: row.newEmail, previousEmail };
}
