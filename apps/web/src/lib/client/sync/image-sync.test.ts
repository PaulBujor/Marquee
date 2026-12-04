import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { seedMediaId, type MediaRecord } from '#lib/sync/events.js';
import { openDb, setActiveUser } from '#lib/client/idb/db.js';
import { putMedia } from '#lib/client/idb/media.js';
import { getMediaImages, putMediaImages } from '#lib/client/idb/images.js';
import { IMAGE_SYNC_MAX, resetImageSyncCooldowns, runImageSync } from './image-sync';

setActiveUser('image-sync-test');

beforeEach(async () => {
	resetImageSyncCooldowns();
	const db = await openDb();
	await db.clear('media');
	await db.clear('mediaImages');
});

function media(externalId: string): MediaRecord {
	return {
		id: seedMediaId('tmdb', externalId),
		provider: 'tmdb',
		externalId,
		source: 'linked',
		type: 'movie',
		title: externalId,
		year: 1999,
		posterPath: '/p.jpg',
		backdropPath: '/b.jpg',
		overview: '',
		genres: [],
		releaseDate: null,
		status: null,
		inProduction: null,
		firstAirDate: null,
		lastAirDate: null,
		unavailableAt: null,
		version: 1,
		seasons: null,
		episodes: null,
		credits: null
	};
}

function stub() {
	let calls = 0;
	const fetchFn = (async () => {
		calls++;
		return new Response(new Blob([new Uint8Array([1, 2, 3])]), { status: 200 });
	}) as unknown as typeof fetch;
	return { fetchFn, calls: () => calls };
}

describe('runImageSync', () => {
	it('fetches poster + backdrop blobs for cached media and stores them', async () => {
		await putMedia(media('movie/603'));
		const { fetchFn } = stub();
		const result = await runImageSync(fetchFn);

		const imgs = await getMediaImages(seedMediaId('tmdb', 'movie/603'));
		expect(imgs?.poster?.size).toBeGreaterThan(0);
		expect(imgs?.backdrop?.size).toBeGreaterThan(0);
		expect(result.stored).toBe(1);
	});

	it('skips media whose images are already cached', async () => {
		const id = seedMediaId('tmdb', 'movie/778');
		await putMedia(media('movie/778'));
		await putMediaImages(id, {
			poster: new Blob([new Uint8Array([9])]),
			backdrop: new Blob([new Uint8Array([9])])
		});
		const { fetchFn, calls } = stub();
		await runImageSync(fetchFn);
		expect(calls()).toBe(0); // nothing left to fetch
	});

	it('bounds how many titles it fetches per run', async () => {
		for (let i = 0; i < IMAGE_SYNC_MAX + 3; i++) await putMedia(media(`movie/${1000 + i}`));
		const { fetchFn } = stub();
		const result = await runImageSync(fetchFn);
		expect(result.stored).toBe(IMAGE_SYNC_MAX);
	});

	it('cools down failing image fetches so subsequent titles are not starved, and refreshes changed paths', async () => {
		for (let i = 0; i < IMAGE_SYNC_MAX + 1; i++) await putMedia(media(`movie/${2000 + i}`));
		const deadId = seedMediaId('tmdb', 'movie/2000');
		const tailId = seedMediaId('tmdb', `movie/${2000 + IMAGE_SYNC_MAX}`);
		const t0 = 1_000_000;

		const fetchFn = (async (url: string) => {
			const decoded = decodeURIComponent(url);
			if (decoded.includes('/p.jpg') || decoded.includes('/b.jpg')) {
				return new Response(null, { status: 404 });
			}
			return new Response(new Blob([new Uint8Array([1, 2])]), { status: 200 });
		}) as unknown as typeof fetch;

		// First pass cools down the first 12 failing titles.
		expect(await runImageSync(fetchFn, t0)).toEqual({ stored: 0 });
		// Update the tail entry to a valid artwork path and re-run within cooldown: it must be reached!
		await putMedia({
			...media(`movie/${2000 + IMAGE_SYNC_MAX}`),
			posterPath: '/ok.jpg',
			backdropPath: null
		});
		expect(await runImageSync(fetchFn, t0 + 1000)).toEqual({ stored: 1 });
		expect((await getMediaImages(tailId))?.posterPath).toBe('/ok.jpg');
		expect(await getMediaImages(deadId)).toBeUndefined();

		// When a cached entry gets a new posterPath, image-sync fetches the updated image even while dead titles cool down.
		await putMedia({
			...media(`movie/${2000 + IMAGE_SYNC_MAX}`),
			posterPath: '/ok2.jpg',
			backdropPath: null
		});
		expect(await runImageSync(fetchFn, t0 + 2000)).toEqual({ stored: 1 });
		expect((await getMediaImages(tailId))?.posterPath).toBe('/ok2.jpg');
	});
});
