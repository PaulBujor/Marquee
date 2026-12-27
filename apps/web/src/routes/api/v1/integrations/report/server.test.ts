import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApi, type TestApi } from '#lib/testing/http.js';
import {
	integrationActivity,
	integrationInstances,
	media,
	mediaExternalIds
} from '#lib/server/db/schema.js';
import {
	INTEGRATION_ACTIVITY_MAX,
	INTEGRATION_INSTANCES_MAX
} from '#lib/server/integrations/index.js';
import { setTestBindings } from '#lib/server/test/cloudflare-workers.js';
import { tmdbMediaId } from '#lib/sync/events.js';
import { POST } from './+server';

const MOVIE_ID = tmdbMediaId('movie', 603);

let api: TestApi;

beforeEach(async () => {
	api = await createTestApi();
});

afterEach(() => {
	setTestBindings({});
});

const postReport = (body: unknown, opts: { token?: string | null; db?: null } = {}) =>
	api.call(POST, {
		path: '/api/v1/integrations/report',
		method: 'POST',
		token: opts.token === undefined ? api.alice.token : opts.token,
		body,
		db: opts.db
	});

describe('POST /api/v1/integrations/report', () => {
	it('401s without a bearer token and 503s without a db', async () => {
		const unauth = await postReport(
			{ provider: 'stremio', instanceId: 'sbr_12345678', status: 'ok' },
			{ token: null }
		);
		expect(unauth.status).toBe(401);
		expect(unauth.headers.get('www-authenticate')).toBe('Bearer');

		const noDb = await postReport(
			{ provider: 'stremio', instanceId: 'sbr_12345678', status: 'ok' },
			{ db: null }
		);
		expect(noDb.status).toBe(503);
	});

	it('429s when the rate limiter rejects the caller', async () => {
		setTestBindings({
			APP_RATE_LIMITER: { limit: async () => ({ success: false }) } as never
		});
		const res = await postReport({
			provider: 'stremio',
			instanceId: 'sbr_12345678',
			status: 'ok'
		});
		expect(res.status).toBe(429);
		expect(res.headers.get('retry-after')).toBe('60');
	});

	it('400s on invalid JSON or schema violations', async () => {
		expect((await postReport('not-json' as unknown)).status).toBe(400);
		expect(
			(await postReport({ provider: 'bad provider!', instanceId: 'sbr_1', status: 'ok' })).status
		).toBe(400);
		expect(
			(await postReport({ provider: 'stremio', instanceId: '', status: 'unknown' })).status
		).toBe(400);
	});

	it('upserts the instance without overwriting syncRequestedAt', async () => {
		const createdAt = '2025-12-05T18:24:13.000Z';
		const firstRes = await postReport({
			provider: 'Stremio',
			instanceId: 'sbr_12345678',
			status: 'ok',
			createdAt,
			lastRunAt: '2026-01-01T10:00:00.000Z',
			lastCounts: { applied: 2, created: 1, conflicted: 0, skipped: 3 }
		});
		expect(firstRes.status).toBe(200);
		const { id } = (await firstRes.json()) as { ok: true; id: string };

		const requestedAt = new Date('2026-01-01T12:00:00.000Z');
		await api.db
			.update(integrationInstances)
			.set({ syncRequestedAt: requestedAt })
			.where(eq(integrationInstances.id, id));

		const secondRes = await postReport({
			provider: 'stremio',
			instanceId: 'sbr_12345678',
			status: 'error',
			lastError: 'timeout',
			conflicts: [{ id: 'tt0133093', reason: 'no-video-keys' }]
		});
		expect(secondRes.status).toBe(200);
		expect(((await secondRes.json()) as { id: string }).id).toBe(id);

		const [row] = await api.db
			.select()
			.from(integrationInstances)
			.where(eq(integrationInstances.id, id));
		expect(row).toMatchObject({
			provider: 'stremio',
			instanceId: 'sbr_12345678',
			status: 'error',
			lastError: 'timeout',
			conflicts: [{ id: 'tt0133093', reason: 'no-video-keys' }]
		});
		expect(row.syncRequestedAt?.getTime()).toBe(requestedAt.getTime());
		expect(row.createdAt?.getTime()).toBe(Date.parse(createdAt));
	});

	it('backfills a null createdAt when a later report supplies one', async () => {
		const id = 'legacy-inst';
		await api.db.insert(integrationInstances).values({
			id,
			userId: api.alice.id,
			provider: 'stremio',
			instanceId: 'sbr_legacy01',
			status: 'ok',
			createdAt: null
		});

		const pairedAt = '2025-11-01T08:00:00.000Z';
		const res = await postReport({
			provider: 'stremio',
			instanceId: 'sbr_legacy01',
			status: 'ok',
			createdAt: pairedAt
		});
		expect(res.status).toBe(200);

		const [row] = await api.db
			.select({ createdAt: integrationInstances.createdAt })
			.from(integrationInstances)
			.where(eq(integrationInstances.id, id));
		expect(row.createdAt?.getTime()).toBe(Date.parse(pairedAt));
	});

	it('preserves active conflicts when omitted and clears them when explicitly empty', async () => {
		const res1 = await postReport({
			provider: 'stremio',
			instanceId: 'sbr_conflicts',
			status: 'ok',
			conflicts: [{ id: 'tt0098936', reason: 'unreadable-watched' }]
		});
		expect(res1.status).toBe(200);
		const { id } = (await res1.json()) as { id: string };

		// Idle probe heartbeat omits `conflicts`: existing list must remain intact.
		const res2 = await postReport({
			provider: 'stremio',
			instanceId: 'sbr_conflicts',
			status: 'ok'
		});
		expect(res2.status).toBe(200);
		const [afterHeartbeat] = await api.db
			.select({ conflicts: integrationInstances.conflicts })
			.from(integrationInstances)
			.where(eq(integrationInstances.id, id));
		expect(afterHeartbeat.conflicts).toEqual([{ id: 'tt0098936', reason: 'unreadable-watched' }]);

		// Completed run with `conflicts: []`: clears active conflicts.
		const res3 = await postReport({
			provider: 'stremio',
			instanceId: 'sbr_conflicts',
			status: 'ok',
			conflicts: []
		});
		expect(res3.status).toBe(200);
		const [afterClear] = await api.db
			.select({ conflicts: integrationInstances.conflicts })
			.from(integrationInstances)
			.where(eq(integrationInstances.id, id));
		expect(afterClear.conflicts).toEqual([]);
	});

	it('resolves IMDb externalId to mediaId and prunes activity to the newest 150 rows', async () => {
		await api.db.insert(media).values({
			id: MOVIE_ID,
			provider: 'tmdb',
			externalId: 'movie/603',
			type: 'movie',
			title: 'The Matrix'
		});
		await api.db.insert(mediaExternalIds).values({
			mediaId: MOVIE_ID,
			provider: 'imdb',
			externalId: 'tt0133093'
		});

		const baseMs = Date.UTC(2026, 0, 1);
		const preseed = Array.from({ length: INTEGRATION_ACTIVITY_MAX }, (_, idx) => ({
			id: `old-${idx}`,
			userId: api.alice.id,
			apiTokenId: api.alice.row.id,
			provider: 'stremio',
			instanceId: 'sbr_12345678',
			direction: 'out' as const,
			action: 'updated' as const,
			occurredAt: new Date(baseMs + idx * 1000)
		}));
		for (let i = 0; i < preseed.length; i += 8) {
			await api.db.insert(integrationActivity).values(preseed.slice(i, i + 8));
		}

		const res = await postReport({
			provider: 'stremio',
			instanceId: 'sbr_12345678',
			status: 'ok',
			activity: [
				{
					direction: 'out',
					action: 'created',
					externalId: 'tt0133093',
					title: 'The Matrix',
					detail: 'Added to Stremio',
					occurredAt: baseMs + 500_000
				},
				{
					direction: 'out',
					action: 'conflict',
					externalId: 'tt9999999',
					detail: 'no-video-keys',
					occurredAt: baseMs + 501_000
				}
			]
		});
		expect(res.status).toBe(200);

		const rows = await api.db
			.select()
			.from(integrationActivity)
			.where(eq(integrationActivity.userId, api.alice.id));
		expect(rows).toHaveLength(INTEGRATION_ACTIVITY_MAX);

		const resolved = rows.find((row) => row.externalId === 'tt0133093');
		expect(resolved?.mediaId).toBe(MOVIE_ID);
		expect(rows.find((row) => row.id === 'old-0')).toBeUndefined();
		expect(rows.find((row) => row.id === 'old-1')).toBeUndefined();
	});

	it('409s when creating past the per-user instance limit', async () => {
		for (let i = 0; i < INTEGRATION_INSTANCES_MAX; i += 1) {
			await api.db.insert(integrationInstances).values({
				id: `inst-${i}`,
				userId: api.alice.id,
				provider: 'stremio',
				instanceId: `sbr_inst_${i}`,
				status: 'ok'
			});
		}

		const res = await postReport({
			provider: 'stremio',
			instanceId: 'sbr_overflow',
			status: 'ok'
		});
		expect(res.status).toBe(409);
	});
});
