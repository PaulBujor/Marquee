import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApi, type TestApi } from '#lib/testing/http.js';
import { integrationInstances } from '#lib/server/db/schema.js';
import { requestIntegrationSync } from '#lib/server/integrations/index.js';
import { applyEvents } from '#lib/server/sync/projection.js';
import { tmdbMediaId, type EventEnvelope } from '#lib/sync/events.js';
import { setTestBindings } from '#lib/server/test/cloudflare-workers.js';
import { GET } from './+server';

const MID = tmdbMediaId('movie', 603);
const DEVICE = '11111111-1111-1111-1111-111111111111';
const APP_ORIGIN = { surface: 'app' } as const;

let api: TestApi;
let uuids = 0;

/** An event as a client's outbox would hand it over; the sequence is the server's to mint. */
function event<T extends EventEnvelope['type']>(
	type: T,
	payload: EventEnvelope<T>['payload']
): EventEnvelope<T> {
	uuids += 1;
	return {
		id: `00000000-0000-4000-8000-${String(uuids).padStart(12, '0')}`,
		type,
		entityId: MID,
		payload,
		deviceId: DEVICE,
		clientCreatedAt: Date.UTC(2026, 0, 1),
		schemaVersion: 1
	};
}

const syncState = (token: string | null) => api.call(GET, { path: '/api/v1/sync-state', token });

async function sequenceOf(token: string): Promise<unknown> {
	return (await syncState(token)).json();
}

beforeEach(async () => {
	api = await createTestApi();
});

afterEach(() => {
	setTestBindings({});
});

describe('GET /api/v1/sync-state', () => {
	it('rejects a request with no token', async () => {
		const response = await syncState(null);

		expect(response.status).toBe(401);
		expect(response.headers.get('www-authenticate')).toBe('Bearer');
	});

	it('answers the start of the log for a user who has never synced', async () => {
		const response = await syncState(api.alice.token);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ sequence: 0 });
	});

	// The point of the endpoint: a client compares this against what it last reconciled with, so it
	// has to be the watermark the projection actually reserved, not a counter of its own.
	it('moves only when the user’s events are applied', async () => {
		const before = await sequenceOf(api.alice.token);
		await applyEvents(api.db, api.alice.id, APP_ORIGIN, [
			event('tracking.added', { status: 'watching' })
		]);
		const after = await sequenceOf(api.alice.token);

		expect(before).toEqual({ sequence: 0 });
		expect(after).toEqual({ sequence: 1 });
	});

	// Two users' watermarks are their own: one account's writes must never look like another's.
	it('answers the caller’s own watermark', async () => {
		await applyEvents(api.db, api.alice.id, APP_ORIGIN, [
			event('tracking.added', { status: 'watching' }),
			event('tracking.rated', { rating: 4 })
		]);

		expect(await sequenceOf(api.alice.token)).toEqual({ sequence: 2 });
		expect(await sequenceOf(api.bob.token)).toEqual({ sequence: 0 });
	});

	it('answers 503 with no database binding', async () => {
		const response = await api.call(GET, { path: '/api/v1/sync-state', db: null });

		expect(response.status).toBe(503);
	});

	it('429s when the edge rate limiter rejects the caller', async () => {
		setTestBindings({
			APP_RATE_LIMITER: { limit: async () => ({ success: false }) } as never
		});
		const response = await syncState(api.alice.token);

		expect(response.status).toBe(429);
		expect(response.headers.get('retry-after')).toBe('60');
	});

	it('includes syncRequestedAt only when both provider and instanceId are provided', async () => {
		await api.db.insert(integrationInstances).values({
			id: 'inst-1',
			userId: api.alice.id,
			provider: 'stremio',
			instanceId: 'sbr_12345678',
			status: 'ok'
		});

		const plain = await api.call(GET, {
			path: '/api/v1/sync-state?provider=stremio',
			token: api.alice.token
		});
		expect(await plain.json()).toEqual({ sequence: 0 });

		const initial = await api.call(GET, {
			path: '/api/v1/sync-state?provider=stremio&instanceId=sbr_12345678',
			token: api.alice.token
		});
		expect(await initial.json()).toEqual({ sequence: 0, syncRequestedAt: null });

		const requestedAt = await requestIntegrationSync(api.db, api.alice.id, 'inst-1');
		expect(requestedAt).toEqual(expect.any(Number));

		const after = await api.call(GET, {
			path: '/api/v1/sync-state?provider=stremio&instanceId=sbr_12345678',
			token: api.alice.token
		});
		expect(await after.json()).toEqual({ sequence: 0, syncRequestedAt: requestedAt });
	});
});
