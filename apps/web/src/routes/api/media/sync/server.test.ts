import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestApi, installTmdbFetch, type TestApi, type TmdbStub } from '#lib/testing/http.js';
import { setTestBindings } from '#lib/server/test/cloudflare-workers.js';
import { tmdbMediaId, type EventEnvelope } from '#lib/sync/events.js';
import { POST as syncPost } from '../../sync/+server';
import { POST } from './+server';

const DEVICE = '11111111-1111-1111-1111-111111111111';

let api: TestApi;
let stub: TmdbStub | undefined;

beforeEach(async () => {
	api = await createTestApi();
	setTestBindings({ TMDB_API_KEY: 'test-key' });
	// No routes registered: an untracked ref must not reach TMDB at all, and a fetch would throw here.
	stub = installTmdbFetch();
});
afterEach(() => {
	stub?.restore();
	stub = undefined;
});

function refs(count: number) {
	return Array.from({ length: count }, (_, i) => ({
		provider: 'tmdb' as const,
		externalId: `movie/${10_000 + i}`
	}));
}

function mediaSync(count: number): Promise<Response> {
	return api.call(POST, {
		path: '/api/media/sync',
		method: 'POST',
		user: { id: api.alice.id },
		body: { refs: refs(count), have: [] }
	});
}

describe('POST /api/media/sync event budget', () => {
	it('charges refs to the same per-user budget as the events channel', async () => {
		const events: EventEnvelope[] = Array.from({ length: 1_000 }, (_, i) => ({
			id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
			type: 'episode.watched',
			entityId: tmdbMediaId('show', 1399),
			payload: { season: 1, episode: i + 1 },
			deviceId: DEVICE,
			clientCreatedAt: Date.UTC(2026, 0, 1) + i,
			schemaVersion: 1
		}));
		const pushed = await api.call(syncPost, {
			path: '/api/sync',
			method: 'POST',
			user: { id: api.alice.id },
			body: { deviceId: DEVICE, cursor: 0, events }
		});
		expect(pushed.status).toBe(200);

		// 1,000 events + 500 refs twice is exactly the 2,000-event minute, so it still passes.
		expect((await mediaSync(500)).status).toBe(200);
		expect((await mediaSync(500)).status).toBe(200);

		const rejected = await mediaSync(1);
		expect(rejected.status).toBe(429);
		expect(rejected.headers.get('content-type')).toContain('application/problem+json');
		expect(Number(rejected.headers.get('retry-after'))).toBeGreaterThan(0);
	});
});
