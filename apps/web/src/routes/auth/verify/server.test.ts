import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isRedirect, type Cookies } from '@sveltejs/kit';
import { createTestDb } from '#lib/server/db/test-db.js';
import { sessions, users } from '#lib/server/db/schema.js';
import { requestSignIn, SESSION_COOKIE } from '#lib/server/auth/index.js';
import { GET } from './+server';

const ORIGIN = 'https://marquee.test';
type Db = ReturnType<typeof createTestDb>;

function makeCookies() {
	const jar = new Map<string, string>();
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

function extractToken(html: string): string {
	const match = /token=([^&"<\s]+)/.exec(html);
	if (!match) throw new Error('Expected magic-link token in email html');
	return match[1];
}

describe('GET /auth/verify', () => {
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
	});

	it('503s when D1 is unavailable and redirects when token is missing or invalid', async () => {
		const { cookies } = makeCookies();
		await expect(
			GET({
				url: new URL('/auth/verify?token=abc', ORIGIN),
				locals: { user: null, session: null },
				cookies
			} as never)
		).rejects.toMatchObject({ status: 503 });

		for (const path of ['/auth/verify', '/auth/verify?token=bogus-token']) {
			let err: unknown;
			try {
				await GET({
					url: new URL(path, ORIGIN),
					locals: { db, user: null, session: null },
					cookies
				} as never);
			} catch (thrown) {
				err = thrown;
			}
			expect(isRedirect(err) && err.location).toBe('/login?error=invalid');
		}
	});

	it('consumes a valid single-use magic link once, sets the session cookie, and sanitizes redirectTo', async () => {
		let emailHtml = '';
		const sender = {
			send: vi.fn(async ({ html }: { html: string }) => {
				emailHtml = html;
			})
		};
		await requestSignIn({
			db,
			email: alice.email,
			sender,
			origin: ORIGIN,
			mode: 'browser',
			ip: '198.51.100.5'
		});
		const token = extractToken(emailHtml);

		const { cookies, jar } = makeCookies();
		let firstRedirect: unknown;
		try {
			await GET({
				url: new URL(
					`/auth/verify?token=${encodeURIComponent(token)}&redirectTo=%2Fsettings%3Ftab%3D1`,
					ORIGIN
				),
				locals: { db, user: null, session: null },
				cookies
			} as never);
		} catch (thrown) {
			firstRedirect = thrown;
		}
		expect(isRedirect(firstRedirect) && firstRedirect.location).toBe('/settings?tab=1');
		expect(jar.get(SESSION_COOKIE)).toBeTruthy();
		expect(await db.select().from(sessions)).toHaveLength(1);

		// Reusing the same token must fail closed.
		let secondRedirect: unknown;
		try {
			await GET({
				url: new URL(
					`/auth/verify?token=${encodeURIComponent(token)}&redirectTo=https://evil.test`,
					ORIGIN
				),
				locals: { db, user: null, session: null },
				cookies: makeCookies().cookies
			} as never);
		} catch (thrown) {
			secondRedirect = thrown;
		}
		expect(isRedirect(secondRedirect) && secondRedirect.location).toBe('/login?error=invalid');
	});
});
