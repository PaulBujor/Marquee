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
}): RequestEvent {
	setTestBindings({ CRON_SECRET: SECRET });
	const request = new Request('https://app/api/cron/waitlist-digest', {
		method: 'POST',
		headers: opts.header === null ? {} : { 'x-cron-key': opts.header ?? SECRET }
	});
	return { request, locals: { db: opts.db } } as unknown as RequestEvent;
}

describe('POST /api/cron/waitlist-digest', () => {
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

	it('returns ok summary JSON when no waitlist signups are pending', async () => {
		const res = await POST(makeEvent({ db: createTestDb() }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, admins: 0, sent: 0, skipped: 0, pending: 0 });
	});
});
