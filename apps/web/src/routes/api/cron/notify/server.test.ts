import { describe, expect, it } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { createTestDb } from '#lib/server/db/test-db.js';
import { setTestBindings } from '#lib/server/test/cloudflare-workers.js';
import { POST } from './+server';

type RequestEvent = Parameters<typeof POST>[0];
const SECRET = 'cron-secret';

function makeEvent(opts: {
	db?: ReturnType<typeof createTestDb>;
	header?: string | null;
	vapid?: boolean;
}): RequestEvent {
	setTestBindings({
		CRON_SECRET: SECRET,
		...(opts.vapid ? { VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: '{}' } : {})
	});
	const request = new Request('https://app/api/cron/notify', {
		method: 'POST',
		headers: opts.header === null ? {} : { 'x-cron-key': opts.header ?? SECRET }
	});
	return { request, locals: { db: opts.db } } as unknown as RequestEvent;
}

describe('POST /api/cron/notify', () => {
	it('401s without a valid cron secret', async () => {
		for (const header of [null, 'wrong']) {
			try {
				await POST(makeEvent({ db: createTestDb(), header }));
				throw new Error('expected 401');
			} catch (err) {
				expect(isHttpError(err) && err.status).toBe(401);
			}
		}
	});

	it('503s when db is missing', async () => {
		try {
			await POST(makeEvent({ db: undefined }));
			throw new Error('expected 503');
		} catch (err) {
			expect(isHttpError(err) && err.status).toBe(503);
		}
	});

	it('swallows unconfigured VAPID failure and succeeds when configured', async () => {
		const unconfigured = await POST(makeEvent({ db: createTestDb(), vapid: false }));
		expect(unconfigured.status).toBe(200);
		expect(await unconfigured.json()).toEqual({
			notifications: { ok: false, error: 'notifications failed' }
		});

		const configured = await POST(makeEvent({ db: createTestDb(), vapid: true }));
		expect(configured.status).toBe(200);
		expect(await configured.json()).toEqual({
			notifications: { ok: true, dueUsers: 0, sent: 0, pruned: 0 }
		});
	});
});
