import { beforeEach, describe, expect, it } from 'vitest';
import { createTestApi, type TestApi } from '#lib/testing/http.js';
import { integrationActivity, integrationInstances, media } from '#lib/server/db/schema.js';
import { applyEvents } from '#lib/server/sync/projection.js';
import { tmdbMediaId } from '#lib/sync/events.js';
import { GET } from './+server';
import { DELETE } from './[id]/+server';
import { POST as SYNC_POST } from './[id]/sync/+server';

const MOVIE_ID = tmdbMediaId('movie', 603);
const SHOW_ID = tmdbMediaId('show', 1399);
const DEVICE = '11111111-1111-1111-1111-111111111111';

let api: TestApi;

beforeEach(async () => {
	api = await createTestApi();
	await api.db.insert(media).values([
		{
			id: MOVIE_ID,
			provider: 'tmdb',
			externalId: 'movie/603',
			type: 'movie',
			title: 'The Matrix'
		},
		{
			id: SHOW_ID,
			provider: 'tmdb',
			externalId: 'show/1399',
			type: 'show',
			title: 'Game of Thrones'
		}
	]);
});

describe('integrations management API', () => {
	it('401s unauthenticated and bearer-only callers, 503s without db', async () => {
		expect((await api.call(GET, { path: '/api/integrations' })).status).toBe(401);
		expect(
			(await api.call(GET, { path: '/api/integrations', token: api.alice.token })).status
		).toBe(401);
		expect(
			(await api.call(GET, { path: '/api/integrations', user: { id: api.alice.id }, db: null }))
				.status
		).toBe(503);

		expect(
			(
				await api.call(SYNC_POST, {
					path: '/api/integrations/x/sync',
					method: 'POST',
					params: { id: 'x' }
				})
			).status
		).toBe(401);
		expect(
			(
				await api.call(DELETE, {
					path: '/api/integrations/x',
					method: 'DELETE',
					params: { id: 'x' }
				})
			).status
		).toBe(401);
	});

	it('merges inbound API events and outbound activity, supports filters, and detects duplicates', async () => {
		const now = Date.now();
		await api.db.insert(integrationInstances).values([
			{
				id: 'inst-a',
				userId: api.alice.id,
				apiTokenId: api.alice.row.id,
				provider: 'stremio',
				instanceId: 'sbr_aaaaaaaa',
				status: 'ok',
				updatedAt: new Date(now - 60_000)
			},
			{
				id: 'inst-b',
				userId: api.alice.id,
				apiTokenId: api.alice.row.id,
				provider: 'stremio',
				instanceId: 'sbr_bbbbbbbb',
				status: 'ok',
				updatedAt: new Date(now - 120_000)
			},
			{
				id: 'inst-bob',
				userId: api.bob.id,
				apiTokenId: api.bob.row.id,
				provider: 'stremio',
				instanceId: 'sbr_cccccccc',
				status: 'ok',
				updatedAt: new Date(now)
			}
		]);

		await applyEvents(api.db, api.alice.id, { surface: 'api', apiTokenId: api.alice.row.id }, [
			{
				id: '00000000-0000-4000-8000-000000000001',
				type: 'episode.watched',
				entityId: SHOW_ID,
				payload: { season: 1, episode: 2 },
				deviceId: DEVICE,
				clientCreatedAt: now - 10_000,
				schemaVersion: 1
			}
		]);

		await api.db.insert(integrationActivity).values([
			{
				id: 'act-out',
				userId: api.alice.id,
				apiTokenId: api.alice.row.id,
				provider: 'stremio',
				instanceId: 'sbr_aaaaaaaa',
				direction: 'out',
				action: 'created',
				mediaId: MOVIE_ID,
				externalId: 'tt0133093',
				title: 'The Matrix',
				detail: 'Added to Stremio',
				occurredAt: new Date(now - 5_000)
			},
			{
				id: 'act-conflict',
				userId: api.alice.id,
				apiTokenId: api.alice.row.id,
				provider: 'stremio',
				instanceId: 'sbr_aaaaaaaa',
				direction: 'out',
				action: 'conflict',
				externalId: 'tt9999999',
				detail: 'no-video-keys',
				occurredAt: new Date(now - 2_000)
			}
		]);

		const allRes = await api.call(GET, {
			path: '/api/integrations',
			user: { id: api.alice.id }
		});
		expect(allRes.status).toBe(200);
		const all = (await allRes.json()) as {
			instances: { id: string }[];
			duplicateProviders: string[];
			activity: {
				direction: string;
				action: string;
				title: string | null;
				mediaType: string | null;
				tmdbId: number | null;
				detail: string | null;
			}[];
		};
		expect(all.instances.map((i) => i.id)).toEqual(['inst-a', 'inst-b']);
		expect(all.duplicateProviders).toEqual(['stremio']);
		expect(all.activity).toHaveLength(3);
		expect(all.activity.find((a) => a.action === 'created')).toMatchObject({
			direction: 'out',
			title: 'The Matrix',
			mediaType: 'movie',
			tmdbId: 603
		});
		expect(all.activity.find((a) => a.action === 'watched')).toMatchObject({
			direction: 'in',
			title: 'Game of Thrones',
			mediaType: 'show',
			tmdbId: 1399,
			detail: 'S01E02'
		});

		const inRes = await api.call(GET, {
			path: '/api/integrations?direction=in',
			user: { id: api.alice.id }
		});
		const inBody = (await inRes.json()) as { activity: { direction: string }[] };
		expect(inBody.activity).toHaveLength(1);
		expect(inBody.activity[0]?.direction).toBe('in');

		const conflictRes = await api.call(GET, {
			path: '/api/integrations?action=conflict',
			user: { id: api.alice.id }
		});
		const conflictBody = (await conflictRes.json()) as { activity: { action: string }[] };
		expect(conflictBody.activity).toHaveLength(1);
		expect(conflictBody.activity[0]?.action).toBe('conflict');
	});

	it('isolates sync requests and dismisses across users', async () => {
		await api.db.insert(integrationInstances).values({
			id: 'inst-alice',
			userId: api.alice.id,
			provider: 'stremio',
			instanceId: 'sbr_alice123',
			status: 'ok'
		});

		const bobSync = await api.call(SYNC_POST, {
			path: '/api/integrations/inst-alice/sync',
			method: 'POST',
			user: { id: api.bob.id },
			params: { id: 'inst-alice' }
		});
		expect(bobSync.status).toBe(404);

		const bobDismiss = await api.call(DELETE, {
			path: '/api/integrations/inst-alice',
			method: 'DELETE',
			user: { id: api.bob.id },
			params: { id: 'inst-alice' }
		});
		expect(bobDismiss.status).toBe(404);

		const aliceSync = await api.call(SYNC_POST, {
			path: '/api/integrations/inst-alice/sync',
			method: 'POST',
			user: { id: api.alice.id },
			params: { id: 'inst-alice' }
		});
		expect(aliceSync.status).toBe(200);
		expect((await aliceSync.json()) as { syncRequestedAt: number }).toMatchObject({
			syncRequestedAt: expect.any(Number)
		});

		const aliceDismiss = await api.call(DELETE, {
			path: '/api/integrations/inst-alice',
			method: 'DELETE',
			user: { id: api.alice.id },
			params: { id: 'inst-alice' }
		});
		expect(aliceDismiss.status).toBe(200);
	});
});
