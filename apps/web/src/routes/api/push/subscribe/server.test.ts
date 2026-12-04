import { beforeEach, describe, expect, it } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { createTestDb } from '#lib/server/db/test-db.js';
import { pushSubscriptions, users } from '#lib/server/db/schema.js';
import { PUSH_SUBSCRIPTIONS_MAX, upsertSubscription } from '#lib/server/push/subscriptions.js';
import { POST } from './+server';

type Db = ReturnType<typeof createTestDb>;
type PostEvent = Parameters<typeof POST>[0];

const USER = 'user-1';
const OTHER = 'user-2';
const BODY = {
	endpoint: 'https://fcm.googleapis.com/fcm/send/ep-1',
	keys: { p256dh: `B${'A'.repeat(86)}`, auth: 'AQEBAQEBAQEBAQEBAQEBAQ' },
	deviceId: 'device-1',
	deviceLabel: 'Chrome on Windows',
	timezone: 'Europe/Madrid'
};

function call(
	db: Db | undefined,
	user: { id: string } | null,
	body: unknown
): ReturnType<typeof POST> {
	return POST({
		locals: { db, user },
		request: { json: async () => body }
	} as unknown as PostEvent);
}

async function status(run: () => unknown): Promise<number> {
	try {
		await run();
		throw new Error('expected throw');
	} catch (err) {
		if (isHttpError(err)) return err.status;
		throw err;
	}
}

let db: Db;
beforeEach(async () => {
	db = createTestDb();
	await db.insert(users).values({ id: USER, email: 'u1@x.com', status: 'enabled' });
	await db.insert(users).values({ id: OTHER, email: 'u2@x.com', status: 'enabled' });
});

describe('POST /api/push/subscribe', () => {
	it('401s when unauthenticated and 503s without a db', async () => {
		expect(await status(() => call(db, null, BODY))).toBe(401);
		expect(await status(() => call(undefined, { id: USER }, BODY))).toBe(503);
	});

	it('stores the subscription and returns 201', async () => {
		const res = await call(db, { id: USER }, BODY);
		expect(res.status).toBe(201);
		const rows = await db.select().from(pushSubscriptions);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			userId: USER,
			endpoint: BODY.endpoint,
			deviceLabel: 'Chrome on Windows',
			timezone: 'Europe/Madrid'
		});
	});

	it('400s on a malformed body', async () => {
		const res = await call(db, { id: USER }, { endpoint: 'http://insecure', keys: {} });
		expect(res.status).toBe(400);
	});

	it('409s when another user already owns the endpoint', async () => {
		expect((await call(db, { id: USER }, BODY)).status).toBe(201);
		const conflict = await call(db, { id: OTHER }, BODY);
		expect(conflict.status).toBe(409);
	});

	it('409s once the user reaches the subscription limit', async () => {
		const limitUser = 'user-limit';
		await db.insert(users).values({ id: limitUser, email: 'limit@x.com', status: 'enabled' });
		for (let i = 0; i < PUSH_SUBSCRIPTIONS_MAX; i++) {
			await upsertSubscription(db, limitUser, {
				...BODY,
				endpoint: `https://fcm.googleapis.com/fcm/send/ep-${i}`
			});
		}
		const overLimit = await call(
			db,
			{ id: limitUser },
			{ ...BODY, endpoint: 'https://fcm.googleapis.com/fcm/send/ep-extra' }
		);
		expect(overLimit.status).toBe(409);
	});
});
