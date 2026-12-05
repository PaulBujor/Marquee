import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isActionFailure, isRedirect } from '@sveltejs/kit';
import { createTestDb } from '#lib/server/db/test-db.js';
import { adminAudit, apiTokens, sessions, users } from '#lib/server/db/schema.js';
import { createApiToken } from '#lib/server/api/auth.js';
import { createSession } from '#lib/server/auth/session.js';
import { DELETE_REFUSALS } from '#lib/server/auth/deletion.js';
import { load as layoutLoad } from './+layout.server';
import { load as overviewLoad } from './+page.server';
import { load as usersLoad } from './users/+page.server';
import { actions as userActions, load as userDetailLoad } from './users/[id]/+page.server';
import { load as auditLoad } from './audit/+page.server';

const { sendMock } = vi.hoisted(() => ({
	sendMock: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/server/email/index.js', () => ({
	createEmailSender: () => ({ send: sendMock })
}));

type Db = ReturnType<typeof createTestDb>;

function makeUser(
	id: string,
	email: string,
	role: 'admin' | 'user' = 'user',
	status: 'enabled' | 'pending' | 'blocked' = 'enabled'
) {
	return {
		id,
		email,
		role,
		status,
		signupIp: null,
		blockedReason: null,
		createdAt: new Date(),
		updatedAt: new Date()
	};
}

function formRequest(url: string, fields: Record<string, string>) {
	return new Request(url, {
		method: 'POST',
		body: new URLSearchParams(fields)
	});
}

describe('admin routes', () => {
	let db: Db;
	const adminUser = makeUser('admin-1', 'admin@example.com', 'admin', 'enabled');
	const regularUser = makeUser('user-1', 'member@example.com', 'user', 'enabled');

	beforeEach(async () => {
		db = createTestDb();
		await db
			.insert(users)
			.values([
				adminUser,
				regularUser,
				makeUser('user-pct', '100%_real@example.com', 'user', 'enabled'),
				makeUser('user-pend', 'wait@example.com', 'user', 'pending')
			]);
		sendMock.mockClear();
	});

	it('stealth-404s unauthenticated and non-admin requests across all admin loads and actions', async () => {
		for (const actor of [null, regularUser]) {
			await expect(layoutLoad({ locals: { user: actor, db } } as never)).rejects.toMatchObject({
				status: 404
			});
			await expect(overviewLoad({ locals: { user: actor, db } } as never)).rejects.toMatchObject({
				status: 404
			});
			await expect(
				usersLoad({
					locals: { user: actor, db },
					url: new URL('https://marquee.test/admin/users')
				} as never)
			).rejects.toMatchObject({ status: 404 });
			await expect(
				userDetailLoad({ locals: { user: actor, db }, params: { id: 'user-1' } } as never)
			).rejects.toMatchObject({ status: 404 });
			await expect(
				auditLoad({
					locals: { user: actor, db },
					url: new URL('https://marquee.test/admin/audit')
				} as never)
			).rejects.toMatchObject({ status: 404 });
			await expect(
				userActions.block({
					locals: { user: actor, db },
					params: { id: 'user-1' },
					request: formRequest('https://marquee.test/admin/users/user-1', { reason: 'abuse case' }),
					getClientAddress: () => '203.0.113.1'
				} as never)
			).rejects.toMatchObject({ status: 404 });
		}
	});

	it('filters users by status, escapes LIKE wildcards, and validates sort columns', async () => {
		const filtered = (await usersLoad({
			locals: { user: adminUser, db },
			url: new URL('https://marquee.test/admin/users?q=%25_&sort=email:asc')
		} as never)) as { rows: { email: string }[] };
		expect(filtered.rows.map((r) => r.email)).toEqual(['100%_real@example.com']);

		const pending = (await usersLoad({
			locals: { user: adminUser, db },
			url: new URL('https://marquee.test/admin/users?status=pending&sort=bogus')
		} as never)) as { rows: { email: string }[]; sort: { key: string; dir: string } };
		expect(pending.rows.map((r) => r.email)).toEqual(['wait@example.com']);
		expect(pending.sort).toEqual({ key: 'createdAt', dir: 'desc' });
	});

	it('enforces block reason bounds, revokes sessions/tokens on block, and guards unblock/delete', async () => {
		await createSession(db, regularUser.id);
		await createApiToken(db, regularUser.id, 'bridge');

		const tooShort = await userActions.block({
			locals: { user: adminUser, db },
			params: { id: regularUser.id },
			request: formRequest('https://marquee.test/admin/users/user-1', { reason: 'no' }),
			getClientAddress: () => '203.0.113.10'
		} as never);
		expect(isActionFailure(tooShort) && tooShort.status).toBe(400);

		const tooLong = await userActions.block({
			locals: { user: adminUser, db },
			params: { id: regularUser.id },
			request: formRequest('https://marquee.test/admin/users/user-1', { reason: 'a'.repeat(501) }),
			getClientAddress: () => '203.0.113.10'
		} as never);
		expect(isActionFailure(tooLong) && tooLong.status).toBe(400);

		const unblockBeforeBlock = await userActions.unblock({
			locals: { user: adminUser, db },
			params: { id: regularUser.id },
			getClientAddress: () => '203.0.113.10'
		} as never);
		expect(isActionFailure(unblockBeforeBlock) && unblockBeforeBlock.status).toBe(400);

		const blockOk = await userActions.block({
			locals: { user: adminUser, db },
			params: { id: regularUser.id },
			request: formRequest('https://marquee.test/admin/users/user-1', {
				reason: 'Automated abuse'
			}),
			getClientAddress: () => '203.0.113.10'
		} as never);
		expect(blockOk).toEqual({ blocked: true, emailed: true, reason: 'Automated abuse' });
		expect(await db.select().from(sessions)).toHaveLength(0);
		const [tok] = await db.select().from(apiTokens);
		expect(tok.revokedAt).not.toBeNull();
		expect(await db.select().from(adminAudit)).toHaveLength(1);

		const unblockOk = await userActions.unblock({
			locals: { user: adminUser, db },
			params: { id: regularUser.id },
			getClientAddress: () => '203.0.113.10'
		} as never);
		expect(unblockOk).toEqual({ unblocked: true, emailed: true });

		// Refuses self-deletion in the admin panel (directing to Settings).
		const selfDel = await userActions.delete({
			locals: { user: adminUser, db },
			params: { id: adminUser.id },
			request: formRequest('https://marquee.test/admin/users/admin-1', {
				confirm: adminUser.email
			}),
			getClientAddress: () => '203.0.113.10'
		} as never);
		expect(isActionFailure(selfDel) && selfDel.data).toEqual({
			deleteError: DELETE_REFUSALS.self
		});

		// Allows deleting a regular user with matching email confirmation.
		let redirectErr: unknown;
		try {
			await userActions.delete({
				locals: { user: adminUser, db },
				params: { id: regularUser.id },
				request: formRequest('https://marquee.test/admin/users/user-1', {
					confirm: regularUser.email
				}),
				getClientAddress: () => '203.0.113.10'
			} as never);
		} catch (err) {
			redirectErr = err;
		}
		expect(isRedirect(redirectErr) && redirectErr.location).toBe('/admin/users');

		const audit = (await auditLoad({
			locals: { user: adminUser, db },
			url: new URL('https://marquee.test/admin/audit?sort=action:asc')
		} as never)) as { rows: unknown[]; sort: { key: string; dir: string } };
		expect(audit.rows).toHaveLength(3);
		expect(audit.sort).toEqual({ key: 'action', dir: 'asc' });
	});
});
