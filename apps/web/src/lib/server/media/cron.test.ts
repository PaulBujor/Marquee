import { describe, expect, it } from 'vitest';
import { createTestDb } from '#lib/server/db/test-db.js';
import { media } from '#lib/server/db/schema.js';
import { seedMediaId } from '#lib/sync/events.js';
import { createMemoryQueue } from '#lib/server/queue/memory.js';
import { ENQUEUE_MAX, enqueueStaleMedia } from './cron';
import { SHOW_RECHECK_MS } from './hydrate';
import type { MediaRefreshMessage } from './refresh-consumer';

const T0 = Date.UTC(2026, 6, 24);

/** Insert a bare media row (refreshedAt 0 ⇒ always considered stale). */
async function seedMedia(
	db: ReturnType<typeof createTestDb>,
	externalId: string,
	over: {
		type: 'movie' | 'show';
		inProduction?: boolean | null;
		releaseDate?: string | null;
		status?: string | null;
		unavailableAt?: Date | null;
		refreshedAt?: number;
	}
) {
	await db.insert(media).values({
		id: seedMediaId('tmdb', externalId),
		provider: 'tmdb',
		externalId,
		source: 'linked',
		type: over.type,
		title: externalId,
		inProduction: over.inProduction ?? null,
		releaseDate: over.releaseDate ?? null,
		status: over.status ?? null,
		unavailableAt: over.unavailableAt ?? null,
		version: 1,
		refreshedAt: over.refreshedAt ?? 0
	});
}

describe('enqueueStaleMedia', () => {
	it('enqueues in-production shows + unreleased movies (skips finished shows + released movies)', async () => {
		const db = createTestDb();
		await seedMedia(db, 'show/1', { type: 'show', inProduction: true });
		// Just refreshed: a finished show is only re-checked once it is older than the re-check window.
		await seedMedia(db, 'show/2', {
			type: 'show',
			inProduction: false,
			status: 'Ended',
			refreshedAt: T0 - 1000
		});
		await seedMedia(db, 'movie/3', { type: 'movie', releaseDate: null });
		await seedMedia(db, 'movie/4', { type: 'movie', releaseDate: '2027-01-01' });
		await seedMedia(db, 'movie/5', { type: 'movie', releaseDate: '2020-01-01' });

		const queue = createMemoryQueue<MediaRefreshMessage>();
		const result = await enqueueStaleMedia(db, queue, T0);

		expect(result).toEqual({ scanned: 3, queued: 3, capped: false });
		expect(queue.items).toHaveLength(3);
		expect(queue.items.map((m) => m.externalId).sort()).toEqual(['movie/3', 'movie/4', 'show/1']);
		expect(queue.items.every((m) => m.provider === 'tmdb' && m.force === undefined)).toBe(true);
	});

	// The two loopers: an unavailable title in either bucket was selected every night forever, 5 TMDB calls a night.
	it('skips an unavailable title in every branch', async () => {
		const db = createTestDb();
		const unavailableAt = new Date(T0);
		await seedMedia(db, 'show/20', { type: 'show', inProduction: true, unavailableAt });
		await seedMedia(db, 'show/21', {
			type: 'show',
			inProduction: false,
			status: 'Returning Series',
			unavailableAt
		});
		await seedMedia(db, 'movie/22', { type: 'movie', releaseDate: null, unavailableAt });
		await seedMedia(db, 'movie/23', { type: 'movie', releaseDate: '2027-01-01', unavailableAt });
		await seedMedia(db, 'show/24', {
			type: 'show',
			inProduction: false,
			status: 'Ended',
			refreshedAt: T0 - SHOW_RECHECK_MS,
			unavailableAt
		});
		const queue = createMemoryQueue<MediaRefreshMessage>();

		expect(await enqueueStaleMedia(db, queue, T0)).toEqual({
			scanned: 0,
			queued: 0,
			capped: false
		});
		expect(queue.items).toEqual([]);
	});

	it('returns zeroes and enqueues nothing when nothing is unsettled', async () => {
		const db = createTestDb();
		await seedMedia(db, 'show/8', {
			type: 'show',
			inProduction: false,
			status: 'Ended',
			refreshedAt: T0 - 1000
		});
		await seedMedia(db, 'movie/9', { type: 'movie', releaseDate: '2020-01-01', refreshedAt: T0 });
		const queue = createMemoryQueue<MediaRefreshMessage>();

		expect(await enqueueStaleMedia(db, queue, T0)).toEqual({
			scanned: 0,
			queued: 0,
			capped: false
		});
		expect(queue.items).toEqual([]);
	});

	it('sweeps a between-seasons show — in_production false but an airing status', async () => {
		const db = createTestDb();
		// The case `needsRefresh` covers via AIRING_STATUSES; the sweep has to match the same rule.
		await seedMedia(db, 'show/42', {
			type: 'show',
			inProduction: false,
			status: 'Returning Series'
		});
		const queue = createMemoryQueue<MediaRefreshMessage>();
		const result = await enqueueStaleMedia(db, queue, T0);
		expect(result.scanned).toBe(1);
		expect(result.queued).toBe(1);
	});

	it('re-checks a finished show that has not been pulled inside the window', async () => {
		const db = createTestDb();
		// The stale-season case: cached as `Ended` when it only had season 1, then TMDB added season 2.
		await seedMedia(db, 'show/60', {
			type: 'show',
			inProduction: false,
			status: 'Ended',
			refreshedAt: T0 - SHOW_RECHECK_MS
		});
		const queue = createMemoryQueue<MediaRefreshMessage>();

		const result = await enqueueStaleMedia(db, queue, T0);

		expect(result).toEqual({ scanned: 1, queued: 1, capped: false });
		expect(queue.items).toEqual([{ provider: 'tmdb', externalId: 'show/60' }]);
	});

	it('does not re-enqueue a finished show refreshed yesterday', async () => {
		const db = createTestDb();
		await seedMedia(db, 'show/61', {
			type: 'show',
			inProduction: false,
			status: 'Ended',
			refreshedAt: T0 - 86_400_000
		});
		const queue = createMemoryQueue<MediaRefreshMessage>();

		expect(await enqueueStaleMedia(db, queue, T0)).toEqual({
			scanned: 0,
			queued: 0,
			capped: false
		});
	});

	it('caps the long-stale branch per query, not on the merged result', async () => {
		const db = createTestDb();
		for (let i = 0; i < 7; i++) {
			await seedMedia(db, `show/${2000 + i}`, {
				type: 'show',
				inProduction: false,
				status: 'Ended',
				refreshedAt: T0 - SHOW_RECHECK_MS - i
			});
		}
		const queue = createMemoryQueue<MediaRefreshMessage>();

		const result = await enqueueStaleMedia(db, queue, T0, false, 5);

		expect(result.queued).toBe(5);
		expect(result.capped).toBe(true);
		// `max + 1` per branch, so the overflow is visible without counting the whole catalog.
		expect(result.scanned).toBe(6);
	});

	it('counts a show matching both show branches once', async () => {
		const db = createTestDb();
		await seedMedia(db, 'show/43', {
			type: 'show',
			inProduction: true,
			status: 'Returning Series'
		});
		const queue = createMemoryQueue<MediaRefreshMessage>();
		const result = await enqueueStaleMedia(db, queue, T0);
		expect(result.scanned).toBe(1);
		expect(result.queued).toBe(1);
		expect(queue.items).toHaveLength(1);
	});

	// Exercised against an injected cap: seeding 5000+ rows to prove the boundary costs seconds.
	it('caps a run at the enqueue ceiling and reports the overflow', async () => {
		const db = createTestDb();
		for (let i = 0; i < 7; i++) {
			await seedMedia(db, `show/${1000 + i}`, { type: 'show', inProduction: true });
		}
		const queue = createMemoryQueue<MediaRefreshMessage>();
		const result = await enqueueStaleMedia(db, queue, T0, false, 5);
		expect(result.queued).toBe(5);
		expect(result.capped).toBe(true);
		expect(queue.items).toHaveLength(5);
		// The per-branch read stops at `max + 1`, so `scanned` proves overflow without the full count.
		expect(result.scanned).toBe(6);
	});

	it('defaults the ceiling to ENQUEUE_MAX', async () => {
		const db = createTestDb();
		await seedMedia(db, 'show/1', { type: 'show', inProduction: true });
		const queue = createMemoryQueue<MediaRefreshMessage>();
		const result = await enqueueStaleMedia(db, queue, T0);
		expect(ENQUEUE_MAX).toBe(5000);
		expect(result.capped).toBe(false);
		expect(result.queued).toBe(1);
	});

	it('carries force through to every enqueued message', async () => {
		const db = createTestDb();
		await seedMedia(db, 'show/50', { type: 'show', inProduction: true });
		const queue = createMemoryQueue<MediaRefreshMessage>();

		await enqueueStaleMedia(db, queue, T0, true);

		expect(queue.items).toEqual([{ provider: 'tmdb', externalId: 'show/50', force: true }]);
	});
});
