import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, setActiveUser } from './db';
import { getMediaImages, pruneMediaImages, putMediaImages } from './images';

setActiveUser('images-test');

async function putRaw(id: string, updatedAt: number) {
	const db = await openDb();
	await db.put('mediaImages', { id, poster: null, backdrop: null, updatedAt });
}

beforeEach(async () => {
	const db = await openDb();
	await db.clear('mediaImages'); // fake-indexeddb persists across a file's tests
});

describe('pruneMediaImages', () => {
	it('drops blobs for ids outside the keep set', async () => {
		await putRaw('keep-1', 1);
		await putRaw('drop-1', 2);
		await putRaw('keep-2', 3);

		const deleted = await pruneMediaImages(new Set(['keep-1', 'keep-2']));

		expect(deleted).toBe(1);
		expect(await getMediaImages('drop-1')).toBeUndefined();
		expect(await getMediaImages('keep-1')).toBeDefined();
		expect(await getMediaImages('keep-2')).toBeDefined();
	});

	it('evicts the least-recently-updated survivors past the cap under storage pressure', async () => {
		await putRaw('old', 10);
		await putRaw('mid', 20);
		await putRaw('new', 30);

		const deleted = await pruneMediaImages(new Set(['old', 'mid', 'new']), 2, async () => 0.95);

		expect(deleted).toBe(1);
		expect(await getMediaImages('old')).toBeUndefined(); // oldest evicted
		expect(await getMediaImages('mid')).toBeDefined();
		expect(await getMediaImages('new')).toBeDefined();
	});

	it('keeps tracked survivors past the cap when storage is not under pressure', async () => {
		await putRaw('old', 10);
		await putRaw('mid', 20);
		await putRaw('new', 30);

		const deleted = await pruneMediaImages(new Set(['old', 'mid', 'new']), 2, async () => 0.1);

		expect(deleted).toBe(0); // re-fetchable images, plenty of space — don't evict tracked titles
		expect(await getMediaImages('old')).toBeDefined();
		expect(await getMediaImages('mid')).toBeDefined();
		expect(await getMediaImages('new')).toBeDefined();
	});

	it('enforces the cap as a backstop when storage usage is unknown', async () => {
		await putRaw('old', 10);
		await putRaw('mid', 20);
		await putRaw('new', 30);

		const deleted = await pruneMediaImages(new Set(['old', 'mid', 'new']), 2, async () => null);

		expect(deleted).toBe(1);
		expect(await getMediaImages('old')).toBeUndefined();
	});

	it('keeps everything when nothing is orphaned and the cap isn’t exceeded', async () => {
		await putRaw('a', 1);
		await putRaw('b', 2);
		expect(await pruneMediaImages(new Set(['a', 'b']))).toBe(0);
	});

	it('completes cleanly when usage() resolves across an async tick', async () => {
		await putRaw('old', 10);
		await putRaw('new', 20);
		const deleted = await pruneMediaImages(
			new Set(['old', 'new']),
			1,
			() => new Promise((resolve) => setTimeout(() => resolve(0.95), 5))
		);
		expect(deleted).toBe(1);
		expect(await getMediaImages('old')).toBeUndefined();
		expect(await getMediaImages('new')).toBeDefined();
	});

	it('putMediaImages merges poster and backdrop atomically while preserving path stamps', async () => {
		const poster = new Blob([new Uint8Array([1])]);
		const backdrop = new Blob([new Uint8Array([2])]);
		await Promise.all([
			putMediaImages('atomic-1', { poster, posterPath: '/p.jpg' }),
			putMediaImages('atomic-1', { backdrop, backdropPath: '/b.jpg' })
		]);
		const row = await getMediaImages('atomic-1');
		expect(row?.poster?.size).toBe(1);
		expect(row?.backdrop?.size).toBe(1);
		expect(row?.posterPath).toBe('/p.jpg');
		expect(row?.backdropPath).toBe('/b.jpg');
	});
});
