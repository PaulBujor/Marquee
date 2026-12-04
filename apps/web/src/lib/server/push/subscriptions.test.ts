import { beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '#lib/server/db/test-db.js';
import { pushSubscriptions, users } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import {
	deleteSubscription,
	listSubscriptions,
	PUSH_SUBSCRIPTIONS_MAX,
	pushSubscribeSchema,
	upsertSubscription
} from './subscriptions';

type Db = ReturnType<typeof createTestDb>;

const USER = 'user-1';
const OTHER = 'user-2';
const VALID_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/ep-1';
const VALID_P256DH = `B${'A'.repeat(86)}`;
const VALID_AUTH = 'AQEBAQEBAQEBAQEBAQEBAQ';
const ROTATED_P256DH = `B${'B'.repeat(86)}`;
const ROTATED_AUTH = 'AgICAgICAgICAgICAgICAg';

function input(over: Partial<Parameters<typeof upsertSubscription>[2]> = {}) {
	return {
		endpoint: VALID_ENDPOINT,
		keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
		deviceId: 'device-1',
		...over
	};
}

let db: Db;
beforeEach(async () => {
	db = createTestDb();
	await db.insert(users).values({ id: USER, email: 'u1@x.com', status: 'enabled' });
	await db.insert(users).values({ id: OTHER, email: 'u2@x.com', status: 'enabled' });
});

describe('pushSubscribeSchema', () => {
	it('accepts a well-formed subscription with optional fields', () => {
		const parsed = pushSubscribeSchema.safeParse(
			input({ deviceLabel: 'Chrome', timezone: 'Europe/Madrid' })
		);
		expect(parsed.success).toBe(true);
	});

	it('accepts supported push service endpoints and rejects disallowed hosts, ports, credentials, and bad keys', () => {
		for (const endpoint of [
			'https://fcm.googleapis.com/fcm/send/ep-1',
			'https://android.googleapis.com/gcm/send/ep-1',
			'https://updates.push.services.mozilla.com/wpush/v2/ep-2',
			'https://web.push.apple.com/Q1234',
			'https://wns2-bn3p.notify.windows.com/w/?token=abc',
			'https://exp.push.samsungosp.com/ep'
		]) {
			expect(pushSubscribeSchema.safeParse(input({ endpoint })).success).toBe(true);
		}
		for (const endpoint of [
			'http://fcm.googleapis.com/fcm/send/ep-1',
			'https://push.example/ep-1',
			'https://127.0.0.1/ep-1',
			'https://user:pass@fcm.googleapis.com/fcm/send/ep-1',
			'https://fcm.googleapis.com:8443/fcm/send/ep-1'
		]) {
			expect(pushSubscribeSchema.safeParse(input({ endpoint })).success).toBe(false);
		}
		expect(
			pushSubscribeSchema.safeParse({ ...input(), keys: { p256dh: '', auth: '' } }).success
		).toBe(false);
		expect(
			pushSubscribeSchema.safeParse({
				...input(),
				keys: { p256dh: `A${'A'.repeat(86)}`, auth: VALID_AUTH }
			}).success
		).toBe(false);
		expect(
			pushSubscribeSchema.safeParse({
				...input(),
				keys: { p256dh: VALID_P256DH, auth: 'short' }
			}).success
		).toBe(false);
		expect(pushSubscribeSchema.safeParse(input({ timezone: 'Not/A_Zone' })).success).toBe(false);
		expect(pushSubscribeSchema.safeParse(input({ timezone: '' })).success).toBe(false);
	});
});

describe('upsertSubscription', () => {
	it('inserts a new subscription', async () => {
		const res = await upsertSubscription(db, USER, input({ timezone: 'Europe/Madrid' }));
		expect(res).toEqual({ ok: true });
		const rows = await db.select().from(pushSubscriptions);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			userId: USER,
			endpoint: VALID_ENDPOINT,
			p256dh: VALID_P256DH,
			auth: VALID_AUTH,
			deviceId: 'device-1',
			timezone: 'Europe/Madrid'
		});
	});

	it('is idempotent by endpoint — re-subscribing updates in place, not duplicates', async () => {
		await upsertSubscription(db, USER, input({ timezone: 'Europe/Madrid' }));
		const res = await upsertSubscription(
			db,
			USER,
			input({
				keys: { p256dh: ROTATED_P256DH, auth: ROTATED_AUTH },
				timezone: 'America/New_York'
			})
		);
		expect(res).toEqual({ ok: true });
		const rows = await db.select().from(pushSubscriptions);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ p256dh: ROTATED_P256DH, timezone: 'America/New_York' });
	});

	it('refuses to overwrite or reassign an endpoint owned by another user', async () => {
		await upsertSubscription(db, USER, input({ timezone: 'Europe/Madrid' }));
		const res = await upsertSubscription(
			db,
			OTHER,
			input({ keys: { p256dh: ROTATED_P256DH, auth: ROTATED_AUTH } })
		);
		expect(res).toEqual({ ok: false, reason: 'conflict' });
		const [row] = await db.select().from(pushSubscriptions);
		expect(row.userId).toBe(USER);
		expect(row.p256dh).toBe(VALID_P256DH);
	});

	it('enforces the per-user subscription limit while still allowing re-subscription of an existing endpoint', async () => {
		for (let i = 0; i < PUSH_SUBSCRIPTIONS_MAX; i++) {
			expect(
				await upsertSubscription(
					db,
					USER,
					input({ endpoint: `https://fcm.googleapis.com/fcm/send/ep-${i}` })
				)
			).toEqual({ ok: true });
		}
		expect(
			await upsertSubscription(
				db,
				USER,
				input({ endpoint: 'https://fcm.googleapis.com/fcm/send/ep-extra' })
			)
		).toEqual({ ok: false, reason: 'limit' });
		expect(
			await upsertSubscription(
				db,
				USER,
				input({
					endpoint: 'https://fcm.googleapis.com/fcm/send/ep-0',
					keys: { p256dh: ROTATED_P256DH, auth: ROTATED_AUTH }
				})
			)
		).toEqual({ ok: true });
	});
});

describe('deleteSubscription', () => {
	it('deletes the caller-owned row and reports success', async () => {
		await upsertSubscription(db, USER, input());
		const [row] = await db.select().from(pushSubscriptions);
		expect(await deleteSubscription(db, USER, row.id)).toBe(true);
		expect(await db.select().from(pushSubscriptions)).toHaveLength(0);
	});

	it('will not delete another user’s subscription', async () => {
		await upsertSubscription(db, USER, input());
		const [row] = await db.select().from(pushSubscriptions);
		expect(await deleteSubscription(db, OTHER, row.id)).toBe(false);
		expect(
			await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.id, row.id))
		).toHaveLength(1);
	});
});

describe('listSubscriptions', () => {
	it('returns only the caller’s rows, newest-used first, with epoch-ms timestamps', async () => {
		await upsertSubscription(
			db,
			USER,
			input({ endpoint: 'https://fcm.googleapis.com/fcm/send/old', deviceLabel: 'Old' }),
			new Date('2026-07-01T00:00:00Z')
		);
		await upsertSubscription(
			db,
			USER,
			input({ endpoint: 'https://fcm.googleapis.com/fcm/send/new', deviceLabel: 'New' }),
			new Date('2026-07-20T00:00:00Z')
		);
		await upsertSubscription(
			db,
			OTHER,
			input({ endpoint: 'https://fcm.googleapis.com/fcm/send/other' })
		);

		const list = await listSubscriptions(db, USER);
		expect(list.map((s) => s.deviceLabel)).toEqual(['New', 'Old']);
		expect(list[0].endpoint).toBe('https://fcm.googleapis.com/fcm/send/new');
		expect(typeof list[0].lastUsedAt).toBe('number');
	});
});
