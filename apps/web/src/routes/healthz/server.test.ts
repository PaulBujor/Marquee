import { describe, expect, it } from 'vitest';
import { createTestDb } from '#lib/server/db/test-db.js';
import { GET } from './+server';

type GetEvent = Parameters<typeof GET>[0];

describe('GET /healthz', () => {
	it('returns 200 ok when the database is reachable', async () => {
		const res = await GET({ locals: { db: createTestDb() } } as unknown as GetEvent);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ status: 'ok' });
	});

	it('returns 503 unavailable when the database binding is absent or fails', async () => {
		const missing = await GET({ locals: { db: undefined } } as unknown as GetEvent);
		expect(missing.status).toBe(503);
		expect(await missing.json()).toEqual({ status: 'unavailable' });
	});
});
