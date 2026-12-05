import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isActionFailure, isRedirect, type Cookies } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { createTestDb } from '#lib/server/db/test-db.js';
import { sessions, users } from '#lib/server/db/schema.js';
import { SESSION_COOKIE } from '#lib/server/auth/index.js';
import { createSession } from '#lib/server/auth/session.js';
import { actions, load } from './+page.server';

const { sendMock, failNextSend } = vi.hoisted(() => {
	let shouldFail = false;
	const sent: { to: string; subject: string; html: string }[] = [];
	const mock = vi.fn(async (msg: { to: string; subject: string; html: string }) => {
		if (shouldFail) {
			shouldFail = false;
			throw new Error('smtp down');
		}
		sent.push(msg);
	});
	return {
		sendMock: Object.assign(mock, { sent }),
		failNextSend: () => {
			shouldFail = true;
		}
	};
});

vi.mock('#lib/server/email/index.js', () => ({
	createEmailSender: () => ({ send: sendMock })
}));

type Db = ReturnType<typeof createTestDb>;

const ORIGIN = 'https://marquee.test';

function makeCookies(initial: Record<string, string> = {}) {
	const jar = new Map(Object.entries(initial));
	const cookies = {
		get: (name: string) => jar.get(name),
		getAll: () => [...jar.entries()].map(([name, value]) => ({ name, value })),
		set: (name: string, value: string) => {
			jar.set(name, value);
		},
		delete: (name: string) => {
			jar.delete(name);
		},
		serialize: (name: string, value: string) => `${name}=${value}`
	} as unknown as Cookies;
	return { cookies, jar };
}

function formRequest(fields: Record<string, string>) {
	return new Request(`${ORIGIN}/login`, {
		method: 'POST',
		body: new URLSearchParams(fields)
	});
}

function extractOtp(html: string): string {
	const match = /monospace;">(\d{6})<\/p>/.exec(html);
	if (!match) throw new Error('Expected 6-digit OTP in email html');
	return match[1];
}

describe('/login routes', () => {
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

	beforeEach(async () => {
		db = createTestDb();
		await db.insert(users).values(alice);
		sendMock.mockClear();
		sendMock.sent.length = 0;
	});

	it('redirects signed-in users from load, maps errors, and sanitizes redirectTo', async () => {
		await expect(
			async () =>
				await load({
					locals: { user: alice, db },
					url: new URL('/login', ORIGIN)
				} as never)
		).rejects.toMatchObject({ status: 303, location: '/' });

		const expiredData = (await load({
			locals: { user: null, db },
			url: new URL('/login?error=expired&redirectTo=//evil.com', ORIGIN)
		} as never)) as { linkError: string | null; redirectTo: string };
		expect(expiredData.linkError).toContain('expired');
		expect(expiredData.redirectTo).toBe('/');

		const safeData = (await load({
			locals: { user: null, db },
			url: new URL('/login?error=other&redirectTo=/search?q=dune', ORIGIN)
		} as never)) as { linkError: string | null; redirectTo: string };
		expect(safeData.linkError).toContain('invalid');
		expect(safeData.redirectTo).toBe('/search?q=dune');
	});

	it('requests sign-in code, rejects invalid email, and surfaces 502 on mail failure', async () => {
		const noDb = await actions.request({
			request: formRequest({ email: alice.email }),
			locals: { user: null },
			url: new URL('/login', ORIGIN),
			getClientAddress: () => '198.51.100.1'
		} as never);
		expect(isActionFailure(noDb) && noDb.status).toBe(503);

		const badEmail = await actions.request({
			request: formRequest({ email: 'not-an-email' }),
			locals: { db, user: null },
			url: new URL('/login', ORIGIN),
			getClientAddress: () => '198.51.100.1'
		} as never);
		expect(isActionFailure(badEmail) && badEmail.status).toBe(400);

		failNextSend();
		const sendErr = await actions.request({
			request: formRequest({ email: alice.email }),
			locals: { db, user: null },
			url: new URL('/login', ORIGIN),
			getClientAddress: () => '198.51.100.1'
		} as never);
		expect(isActionFailure(sendErr) && sendErr.status).toBe(502);

		const ok = await actions.request({
			request: formRequest({ email: ' Alice@example.com ', mode: 'browser' }),
			locals: { db, user: null },
			url: new URL('/login', ORIGIN),
			getClientAddress: () => '198.51.100.1'
		} as never);
		expect(ok).toEqual({
			step: 'request',
			email: 'alice@example.com',
			result: 'sent',
			method: 'link_and_code'
		});
		expect(sendMock.sent).toHaveLength(1);
	});

	it('verifies OTP code, sets session cookie, and enforces safe redirectTo', async () => {
		await actions.request({
			request: formRequest({ email: alice.email, mode: 'standalone' }),
			locals: { db, user: null },
			url: new URL('/login', ORIGIN),
			getClientAddress: () => '198.51.100.2'
		} as never);
		const otp = extractOtp(sendMock.sent[0].html);

		const { cookies } = makeCookies();
		const badFmt = await actions.verify({
			request: formRequest({ email: alice.email, code: '12' }),
			locals: { db, user: null },
			cookies,
			url: new URL('/login', ORIGIN)
		} as never);
		expect(isActionFailure(badFmt) && badFmt.status).toBe(400);

		const wrong = await actions.verify({
			request: formRequest({ email: alice.email, code: otp === '000000' ? '111111' : '000000' }),
			locals: { db, user: null },
			cookies,
			url: new URL('/login', ORIGIN)
		} as never);
		expect(isActionFailure(wrong) && wrong.status).toBe(400);

		let redirected: unknown;
		try {
			await actions.verify({
				request: formRequest({
					email: alice.email,
					code: otp,
					redirectTo: '//evil.example/steal'
				}),
				locals: { db, user: null },
				cookies,
				url: new URL('/login', ORIGIN)
			} as never);
		} catch (err) {
			redirected = err;
		}
		expect(isRedirect(redirected) && redirected.location).toBe('/');
		expect(cookies.get(SESSION_COOKIE)).toBeTruthy();
	});

	it('re-authenticates in place, invalidating the prior D1 session and issuing a fresh one', async () => {
		const prior = await createSession(db, alice.id);
		const { cookies } = makeCookies({ [SESSION_COOKIE]: prior.token });

		await actions.request({
			request: formRequest({ email: alice.email, mode: 'standalone' }),
			locals: { db, user: null },
			url: new URL('/login', ORIGIN),
			getClientAddress: () => '198.51.100.3'
		} as never);
		const otp = extractOtp(sendMock.sent[0].html);

		const unauth = await actions.reauth({
			request: formRequest({ code: otp }),
			locals: { db, user: null },
			cookies,
			url: new URL('/login', ORIGIN)
		} as never);
		expect(isActionFailure(unauth) && unauth.status).toBe(401);

		const res = await actions.reauth({
			request: formRequest({ code: otp }),
			locals: { db, user: alice },
			cookies,
			url: new URL('/login', ORIGIN)
		} as never);
		expect(res).toEqual({ ok: true });
		expect(cookies.get(SESSION_COOKIE)).not.toBe(prior.token);
		expect(await db.select().from(sessions)).toHaveLength(1);
	});

	it('validates and persists waitlist signups on join', async () => {
		const bad = await actions.join({
			request: formRequest({ email: 'bad' }),
			locals: { db, user: null },
			getClientAddress: () => '198.51.100.4'
		} as never);
		expect(isActionFailure(bad) && bad.status).toBe(400);

		const ok = await actions.join({
			request: formRequest({ email: 'Waiter@example.com' }),
			locals: { db, user: null },
			getClientAddress: () => '198.51.100.4'
		} as never);
		expect(ok).toMatchObject({ step: 'join', email: 'waiter@example.com' });
		const [created] = await db.select().from(users).where(eq(users.email, 'waiter@example.com'));
		expect(created.status).toBe('pending');
	});
});
