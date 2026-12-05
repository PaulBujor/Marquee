import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isActionFailure, isRedirect, type Cookies } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { createTestDb } from '#lib/server/db/test-db.js';
import { apiTokens, sessions, users } from '#lib/server/db/schema.js';
import { createApiToken } from '#lib/server/api/auth.js';
import { SESSION_COOKIE } from '#lib/server/auth/index.js';
import { createSession } from '#lib/server/auth/session.js';
import { DELETE_REFUSALS } from '#lib/server/auth/deletion.js';
import { REAUTH_WINDOW_MS } from '#lib/server/auth/passkey.js';
import { actions } from './+page.server';

const { sendMock } = vi.hoisted(() => {
	const sent: { to: string; subject: string; html: string }[] = [];
	const mock = vi.fn(async (msg: { to: string; subject: string; html: string }) => {
		sent.push(msg);
	});
	return { sendMock: Object.assign(mock, { sent }) };
});

vi.mock('#lib/server/email/index.js', () => ({
	createEmailSender: () => ({ send: sendMock })
}));

type Db = ReturnType<typeof createTestDb>;
const ORIGIN = 'https://marquee.test';

function makeCookies(initial: Record<string, string> = {}) {
	const jar = new Map(Object.entries(initial));
	const deleted: string[] = [];
	const cookies = {
		get: (name: string) => jar.get(name),
		getAll: () => [...jar.entries()].map(([name, value]) => ({ name, value })),
		set: (name: string, value: string) => {
			jar.set(name, value);
		},
		delete: (name: string) => {
			jar.delete(name);
			deleted.push(name);
		},
		serialize: (name: string, value: string) => `${name}=${value}`
	} as unknown as Cookies;
	return { cookies, jar, deleted };
}

function formRequest(fields: Record<string, string>) {
	return new Request(`${ORIGIN}/settings/account`, {
		method: 'POST',
		body: new URLSearchParams(fields)
	});
}

function extractOtp(html: string): string {
	const match = /monospace;">(\d{6})<\/p>/.exec(html);
	if (!match) throw new Error('Expected 6-digit OTP in email html');
	return match[1];
}

describe('/settings/account actions', () => {
	let db: Db;
	const alice = {
		id: 'alice',
		email: 'alice@example.com',
		status: 'enabled' as const,
		role: 'user' as const,
		signupIp: null,
		blockedReason: null,
		createdAt: new Date(),
		updatedAt: new Date()
	};
	const bob = {
		id: 'bob',
		email: 'bob@example.com',
		status: 'enabled' as const,
		role: 'admin' as const,
		signupIp: null,
		blockedReason: null,
		createdAt: new Date(),
		updatedAt: new Date()
	};
	const freshSession = { createdAt: new Date() };
	const staleSession = { createdAt: new Date(Date.now() - REAUTH_WINDOW_MS - 10_000) };

	beforeEach(async () => {
		db = createTestDb();
		await db.insert(users).values([alice, bob]);
		sendMock.mockClear();
		sendMock.sent.length = 0;
	});

	it('enforces auth, db, and recent-sign-in gates across account actions', async () => {
		for (const action of [
			actions.requestEmailChange,
			actions.verifyEmailChange,
			actions.deleteAccount
		]) {
			const noDb = await action({
				request: formRequest({}),
				locals: { user: alice, session: freshSession },
				cookies: makeCookies().cookies,
				url: new URL('/settings/account', ORIGIN),
				getClientAddress: () => '198.51.100.1'
			} as never);
			expect(isActionFailure(noDb) && noDb.status).toBe(503);

			const noUser = await action({
				request: formRequest({}),
				locals: { db, user: null, session: null },
				cookies: makeCookies().cookies,
				url: new URL('/settings/account', ORIGIN),
				getClientAddress: () => '198.51.100.1'
			} as never);
			expect(isActionFailure(noUser) && noUser.status).toBe(401);

			const stale = await action({
				request: formRequest({}),
				locals: { db, user: alice, session: staleSession },
				cookies: makeCookies().cookies,
				url: new URL('/settings/account', ORIGIN),
				getClientAddress: () => '198.51.100.1'
			} as never);
			expect(isActionFailure(stale) && stale.status).toBe(403);
		}
	});

	it('completes email change, revokes other sessions and API tokens while preserving caller session', async () => {
		const keep = await createSession(db, alice.id);
		await createSession(db, alice.id);
		await createApiToken(db, alice.id, 'bridge');

		const unchanged = await actions.requestEmailChange({
			request: formRequest({ newEmail: alice.email }),
			locals: { db, user: alice, session: freshSession },
			getClientAddress: () => '198.51.100.2'
		} as never);
		expect(isActionFailure(unchanged) && unchanged.status).toBe(400);

		const taken = await actions.requestEmailChange({
			request: formRequest({ newEmail: bob.email }),
			locals: { db, user: alice, session: freshSession },
			getClientAddress: () => '198.51.100.2'
		} as never);
		expect(isActionFailure(taken) && taken.status).toBe(400);

		const reqOk = await actions.requestEmailChange({
			request: formRequest({ newEmail: 'NewAlice@example.com' }),
			locals: { db, user: alice, session: freshSession },
			getClientAddress: () => '198.51.100.2'
		} as never);
		expect(reqOk).toEqual({ step: 'code', newEmail: 'newalice@example.com' });
		const otp = extractOtp(sendMock.sent[0].html);

		const { cookies } = makeCookies({ [SESSION_COOKIE]: keep.token });
		const badCode = await actions.verifyEmailChange({
			request: formRequest({ newEmail: 'newalice@example.com', code: '00' }),
			locals: { db, user: alice, session: freshSession },
			cookies
		} as never);
		expect(isActionFailure(badCode) && badCode.status).toBe(400);

		const verifyOk = await actions.verifyEmailChange({
			request: formRequest({ newEmail: 'newalice@example.com', code: otp }),
			locals: { db, user: alice, session: freshSession },
			cookies
		} as never);
		expect(verifyOk).toEqual({ step: 'done', newEmail: 'newalice@example.com' });

		const [updatedAlice] = await db.select().from(users).where(eq(users.id, alice.id));
		expect(updatedAlice.email).toBe('newalice@example.com');
		expect(await db.select().from(sessions).where(eq(sessions.userId, alice.id))).toHaveLength(1);
		const [tokenRow] = await db.select().from(apiTokens).where(eq(apiTokens.userId, alice.id));
		expect(tokenRow.revokedAt).not.toBeNull();
	});

	it('guards deleteAccount against last-admin removal and deletes user on confirmation', async () => {
		const adminConfirm = await actions.deleteAccount({
			request: formRequest({ confirmEmail: bob.email }),
			locals: { db, user: bob, session: freshSession },
			cookies: makeCookies().cookies,
			url: new URL('/settings/account', ORIGIN)
		} as never);
		expect(isActionFailure(adminConfirm) && adminConfirm.data).toEqual({
			deleteError: DELETE_REFUSALS['last-admin']
		});

		const wrongEmail = await actions.deleteAccount({
			request: formRequest({ confirmEmail: 'wrong@example.com' }),
			locals: { db, user: alice, session: freshSession },
			cookies: makeCookies().cookies,
			url: new URL('/settings/account', ORIGIN)
		} as never);
		expect(isActionFailure(wrongEmail) && wrongEmail.status).toBe(400);

		const { cookies, deleted } = makeCookies({ [SESSION_COOKIE]: 'tok' });
		let redirected: unknown;
		try {
			await actions.deleteAccount({
				request: formRequest({ confirmEmail: 'ALICE@EXAMPLE.COM' }),
				locals: { db, user: alice, session: freshSession },
				cookies,
				url: new URL('/settings/account', ORIGIN)
			} as never);
		} catch (err) {
			redirected = err;
		}
		expect(isRedirect(redirected) && redirected.location).toBe('/login');
		expect(deleted).toContain(SESSION_COOKIE);
		expect(await db.select().from(users).where(eq(users.id, alice.id))).toHaveLength(0);
	});
});
