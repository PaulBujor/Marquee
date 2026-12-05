import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Cookies } from '@sveltejs/kit';
import { createTestDb } from '#lib/server/db/test-db.js';
import { passkeyChallenges, passkeys, sessions, users } from '#lib/server/db/schema.js';
import {
	PASSKEY_COOKIE,
	PASSKEY_ENROLL_COOKIE,
	REAUTH_WINDOW_MS
} from '#lib/server/auth/passkey.js';
import { GET as LIST_PASSKEYS } from './+server';
import { DELETE as DELETE_PASSKEY } from './[id]/+server';
import { POST as REGISTER_OPTIONS } from './register/options/+server';
import { POST as REGISTER_VERIFY } from './register/verify/+server';
import { POST as LOGIN_OPTIONS } from './login/options/+server';
import { POST as LOGIN_VERIFY } from './login/verify/+server';

const { verifyRegMock, verifyAuthMock, sendEmailMock } = vi.hoisted(() => ({
	verifyRegMock: vi.fn(),
	verifyAuthMock: vi.fn(),
	sendEmailMock: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@simplewebauthn/server', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@simplewebauthn/server')>();
	return {
		...actual,
		verifyRegistrationResponse: verifyRegMock,
		verifyAuthenticationResponse: verifyAuthMock
	};
});

vi.mock('#lib/server/email/index.js', () => ({
	createEmailSender: () => ({ send: sendEmailMock })
}));

type Db = ReturnType<typeof createTestDb>;

const ORIGIN = 'https://marquee.test';
const VALID_REG_BODY = {
	response: {
		id: 'cred-alice-1',
		rawId: 'cred-alice-1',
		type: 'public-key',
		response: { clientDataJSON: 'e30', attestationObject: 'e30' },
		clientExtensionResults: {}
	},
	name: 'Laptop Touch ID'
};

const VALID_AUTH_BODY = {
	response: {
		id: 'cred-alice-1',
		rawId: 'cred-alice-1',
		type: 'public-key',
		response: {
			clientDataJSON: 'e30',
			authenticatorData: 'e30',
			signature: 'e30',
			userHandle: 'alice'
		},
		clientExtensionResults: {}
	},
	redirectTo: 'https://evil.test/phish'
};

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

function makeUser(id: string, email: string, status: 'enabled' | 'blocked' = 'enabled') {
	return {
		id,
		email,
		status,
		role: 'user' as const,
		signupIp: null,
		blockedReason: null,
		createdAt: new Date(),
		updatedAt: new Date()
	};
}

describe('passkey endpoints', () => {
	let db: Db;
	const alice = makeUser('alice', 'alice@example.com');
	const bob = makeUser('bob', 'bob@example.com');

	beforeEach(async () => {
		db = createTestDb();
		await db.insert(users).values([alice, bob]);
		verifyRegMock.mockReset();
		verifyAuthMock.mockReset();
		sendEmailMock.mockClear();
	});

	it('GET /api/passkey requires auth and db, returning no-store list scoped to user', async () => {
		await expect(
			LIST_PASSKEYS({ locals: { user: null, session: null, db } } as never)
		).rejects.toMatchObject({ status: 401 });
		await expect(
			LIST_PASSKEYS({ locals: { user: alice, session: null } } as never)
		).rejects.toMatchObject({ status: 503 });

		await db.insert(passkeys).values([
			{ id: 'pk-a', userId: 'alice', credentialId: 'c-a', publicKey: 'pk', name: 'Alice key' },
			{ id: 'pk-b', userId: 'bob', credentialId: 'c-b', publicKey: 'pk', name: 'Bob key' }
		]);

		const res = await LIST_PASSKEYS({ locals: { user: alice, session: null, db } } as never);
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await res.json()).toEqual({
			passkeys: [expect.objectContaining({ id: 'pk-a', name: 'Alice key' })]
		});
	});

	it('enforces recent-sign-in gate on registration and deletion', async () => {
		const staleSession = {
			id: 's-stale',
			userId: alice.id,
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: new Date(Date.now() - REAUTH_WINDOW_MS - 10_000),
			lastUsedAt: new Date()
		};
		const { cookies } = makeCookies();

		const optRes = await REGISTER_OPTIONS({
			locals: { user: alice, session: staleSession, db },
			url: new URL('/api/passkey/register/options', ORIGIN),
			cookies,
			getClientAddress: () => '203.0.113.1'
		} as never);
		expect(optRes.status).toBe(403);

		const delRes = await DELETE_PASSKEY({
			locals: { user: alice, session: staleSession, db },
			params: { id: 'pk-1' }
		} as never);
		expect(delRes.status).toBe(403);
	});

	it('completes passkey enrolment, clears challenge cookie, and prevents cross-user deletion', async () => {
		const freshSession = {
			id: 's-fresh',
			userId: alice.id,
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: new Date(),
			lastUsedAt: new Date()
		};
		const { cookies, jar, deleted } = makeCookies();

		const optRes = await REGISTER_OPTIONS({
			locals: { user: alice, session: freshSession, db },
			url: new URL('/api/passkey/register/options', ORIGIN),
			cookies,
			getClientAddress: () => '203.0.113.1'
		} as never);
		expect(optRes.status).toBe(200);
		expect(optRes.headers.get('cache-control')).toBe('no-store');
		const challengeId = jar.get(PASSKEY_ENROLL_COOKIE);
		expect(challengeId).toBeTruthy();

		const badJson = await REGISTER_VERIFY({
			locals: { user: alice, session: freshSession, db },
			url: new URL('/api/passkey/register/verify', ORIGIN),
			cookies,
			request: new Request(`${ORIGIN}/api/passkey/register/verify`, {
				method: 'POST',
				body: '{not-json'
			})
		} as never);
		expect(badJson.status).toBe(400);

		verifyRegMock.mockResolvedValueOnce({
			verified: true,
			registrationInfo: {
				credential: {
					id: 'cred-alice-1',
					publicKey: new Uint8Array([1, 2, 3]),
					counter: 0,
					transports: ['internal']
				},
				credentialBackedUp: true
			}
		});

		const verifyRes = await REGISTER_VERIFY({
			locals: { user: alice, session: freshSession, db },
			url: new URL('/api/passkey/register/verify', ORIGIN),
			cookies,
			request: new Request(`${ORIGIN}/api/passkey/register/verify`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(VALID_REG_BODY)
			})
		} as never);
		expect(verifyRes.status).toBe(201);
		expect(verifyRes.headers.get('cache-control')).toBe('no-store');
		expect(deleted).toContain(PASSKEY_ENROLL_COOKIE);
		expect(await db.select().from(passkeyChallenges)).toHaveLength(0);

		const [stored] = await db.select().from(passkeys);
		expect(stored).toMatchObject({ userId: 'alice', name: 'Laptop Touch ID', backedUp: true });

		// Bob cannot delete Alice's passkey.
		const bobSession = { ...freshSession, id: 's-bob', userId: bob.id };
		const crossDelete = await DELETE_PASSKEY({
			locals: { user: bob, session: bobSession, db },
			params: { id: stored.id }
		} as never);
		expect(crossDelete.status).toBe(404);
		expect(await db.select().from(passkeys)).toHaveLength(1);

		const ownerDelete = await DELETE_PASSKEY({
			locals: { user: alice, session: freshSession, db },
			params: { id: stored.id }
		} as never);
		expect(ownerDelete.status).toBe(200);
		expect(await db.select().from(passkeys)).toHaveLength(0);
	});

	it('handles public passkey sign-in lifecycle, sanitized redirectTo, and blocked users', async () => {
		await db.insert(passkeys).values({
			id: 'pk-1',
			userId: alice.id,
			credentialId: 'cred-alice-1',
			publicKey: 'AQID',
			counter: 0,
			name: 'Key'
		});
		const { cookies, jar, deleted } = makeCookies();

		const optRes = await LOGIN_OPTIONS({
			locals: { user: null, session: null, db },
			url: new URL('/api/passkey/login/options', ORIGIN),
			cookies,
			getClientAddress: () => '203.0.113.2'
		} as never);
		expect(optRes.status).toBe(200);
		expect(optRes.headers.get('cache-control')).toBe('no-store');
		expect(jar.get(PASSKEY_COOKIE)).toBeTruthy();

		// Missing/bad challenge rejects with 400.
		const missingCookie = makeCookies();
		const noChallengeRes = await LOGIN_VERIFY({
			locals: { user: null, session: null, db },
			url: new URL('/api/passkey/login/verify', ORIGIN),
			cookies: missingCookie.cookies,
			request: new Request(`${ORIGIN}/api/passkey/login/verify`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(VALID_AUTH_BODY)
			})
		} as never);
		expect(noChallengeRes.status).toBe(400);

		verifyAuthMock.mockResolvedValueOnce({
			verified: true,
			authenticationInfo: { newCounter: 1, credentialBackedUp: false }
		});
		const okRes = await LOGIN_VERIFY({
			locals: { user: null, session: null, db },
			url: new URL('/api/passkey/login/verify', ORIGIN),
			cookies,
			request: new Request(`${ORIGIN}/api/passkey/login/verify`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(VALID_AUTH_BODY)
			})
		} as never);
		expect(okRes.status).toBe(200);
		expect(deleted).toContain(PASSKEY_COOKIE);
		expect(jar.get('session')).toBeTruthy();
		expect(await okRes.json()).toEqual({ redirectTo: '/' });
		expect(await db.select().from(sessions)).toHaveLength(1);

		// Blocked user cannot sign in even with a valid assertion.
		await db.update(users).set({ status: 'blocked' });
		const { cookies: cookies2 } = makeCookies();
		await LOGIN_OPTIONS({
			locals: { user: null, session: null, db },
			url: new URL('/api/passkey/login/options', ORIGIN),
			cookies: cookies2,
			getClientAddress: () => '203.0.113.2'
		} as never);
		verifyAuthMock.mockResolvedValueOnce({
			verified: true,
			authenticationInfo: { newCounter: 2, credentialBackedUp: false }
		});
		const blockedRes = await LOGIN_VERIFY({
			locals: { user: null, session: null, db },
			url: new URL('/api/passkey/login/verify', ORIGIN),
			cookies: cookies2,
			request: new Request(`${ORIGIN}/api/passkey/login/verify`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(VALID_AUTH_BODY)
			})
		} as never);
		expect(blockedRes.status).toBe(403);
	});
});
