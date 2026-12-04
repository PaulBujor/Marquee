import { describe, expect, it } from 'vitest';
import { eq, getTableName } from 'drizzle-orm';
import { createTestDb } from '#lib/server/db/test-db.js';
import { episodes, media, mediaExternalIds, seasons } from '#lib/server/db/schema.js';
import { seedMediaId } from '#lib/sync/events.js';
import type { MediaDetail, SeasonDetail } from '#lib/server/tmdb/index.js';
import { TmdbError } from '#lib/server/tmdb/client.js';
import {
	movieUnreleased,
	needsRefresh,
	parseTmdbExternalId,
	refreshMedia,
	SHOW_RECHECK_MS
} from './hydrate';

type Db = ReturnType<typeof createTestDb>;

/** Records which table each insert/update/delete targets so a test can assert write volume, not just end state. */
function trackWrites(db: Db): { op: 'insert' | 'update' | 'delete'; table: string }[] {
	const writes: { op: 'insert' | 'update' | 'delete'; table: string }[] = [];
	const target = db as unknown as Record<string, (...args: unknown[]) => unknown>;
	for (const op of ['insert', 'update', 'delete'] as const) {
		const original = target[op].bind(db);
		target[op] = (...args: unknown[]) => {
			writes.push({ op, table: getTableName(args[0] as never) });
			return original(...args);
		};
	}
	return writes;
}

const T0 = Date.UTC(2026, 6, 24); // fixed "now" for deterministic TTL tests

const movieDefaults: MediaDetail = {
	tmdbId: 603,
	imdbId: 'tt0133093',
	type: 'movie',
	title: 'The Matrix',
	year: 1999,
	overview: 'Neo.',
	posterPath: '/poster.jpg',
	backdropPath: '/backdrop.jpg',
	rating: 8.3,
	voteCount: 100,
	runtime: 136,
	genres: ['Action'],
	cast: [],
	director: null,
	writers: [],
	producers: [],
	creators: [],
	trailer: null,
	releaseDate: '1999-03-31',
	status: null,
	inProduction: null,
	firstAirDate: null,
	lastAirDate: null,
	seasons: [],
	similar: []
};

function movieStub(overrides: Partial<MediaDetail> = {}) {
	let detailCalls = 0;
	return {
		detailCalls: () => detailCalls,
		client: {
			async getDetails(type: 'movie' | 'show', id: number): Promise<MediaDetail> {
				detailCalls++;
				return { ...movieDefaults, tmdbId: id, type, ...overrides };
			},
			async getSeason(): Promise<SeasonDetail> {
				return { seasonNumber: 0, name: '', overview: '', episodes: [] };
			}
		}
	};
}

interface EpisodeStub {
	episodeNumber: number;
	name: string;
	overview: string;
	airDate: string | null;
	runtime: number | null;
	stillPath: string | null;
}

function showStub() {
	let detailCalls = 0;
	let inProduction = true;
	const season1 = { name: 'Season 1', overview: '', posterPath: null as string | null };
	// The season endpoint's overview, separate from `season1.overview` so tests can vary each.
	let seasonDetailOverview = '';
	const episodesBySeason: Record<number, EpisodeStub[]> = {
		1: [
			{
				episodeNumber: 1,
				name: 'E1',
				overview: '',
				airDate: '2026-01-01',
				runtime: 42,
				stillPath: null
			},
			{
				episodeNumber: 2,
				name: 'E2',
				overview: '',
				airDate: '2026-08-01',
				runtime: 42,
				stillPath: null
			}
		]
	};
	return {
		detailCalls: () => detailCalls,
		addEpisode(ep: { episodeNumber: number; airDate: string | null } & Partial<EpisodeStub>) {
			episodesBySeason[1].push({
				name: `E${ep.episodeNumber}`,
				overview: '',
				runtime: 42,
				stillPath: null,
				...ep
			});
		},
		updateEpisode(episodeNumber: number, patch: Partial<EpisodeStub>) {
			const ep = episodesBySeason[1].find((e) => e.episodeNumber === episodeNumber);
			if (!ep) throw new Error(`no stub episode ${episodeNumber}`);
			Object.assign(ep, patch);
		},
		removeEpisode(episodeNumber: number) {
			episodesBySeason[1] = episodesBySeason[1].filter((e) => e.episodeNumber !== episodeNumber);
		},
		updateSeason(patch: Partial<typeof season1>) {
			Object.assign(season1, patch);
		},
		updateSeasonDetailOverview(overview: string) {
			seasonDetailOverview = overview;
		},
		endProduction() {
			inProduction = false;
		},
		client: {
			async getDetails(type: 'movie' | 'show', id: number): Promise<MediaDetail> {
				detailCalls++;
				return {
					...movieDefaults,
					tmdbId: id,
					type: 'show',
					title: 'Airing Show',
					inProduction,
					status: inProduction ? 'Returning Series' : 'Ended',
					firstAirDate: '2026-01-01',
					lastAirDate: '2026-01-01',
					seasons: [
						{
							seasonNumber: 1,
							name: season1.name,
							episodeCount: episodesBySeason[1].length,
							airDate: '2026-01-01',
							posterPath: season1.posterPath,
							overview: season1.overview
						}
					]
				};
			},
			async getSeason(_showId: number, seasonNumber: number): Promise<SeasonDetail> {
				return {
					seasonNumber,
					name: `Season ${seasonNumber}`,
					overview: seasonNumber === 1 ? seasonDetailOverview : '',
					episodes: (episodesBySeason[seasonNumber] ?? []).map((e) => ({
						episodeNumber: e.episodeNumber,
						name: e.name,
						airDate: e.airDate,
						overview: e.overview,
						stillPath: e.stillPath,
						runtime: e.runtime
					}))
				};
			}
		}
	};
}

describe('parseTmdbExternalId', () => {
	it('parses movie/show external ids', () => {
		expect(parseTmdbExternalId('movie/603')).toEqual({ type: 'movie', tmdbId: 603 });
		expect(parseTmdbExternalId('show/1396')).toEqual({ type: 'show', tmdbId: 1396 });
	});

	it('rejects anything malformed', () => {
		expect(parseTmdbExternalId('603')).toBeNull();
		expect(parseTmdbExternalId('movie/abc')).toBeNull();
		expect(parseTmdbExternalId('person/1')).toBeNull();
		expect(parseTmdbExternalId('')).toBeNull();
	});
});

describe('needsRefresh', () => {
	const base = { type: 'show' as const, status: 'Returning Series', inProduction: true };
	it('always refreshes a pre-relational row (refreshedAt 0)', () => {
		expect(needsRefresh({ ...base, refreshedAt: 0 } as never, T0)).toBe(true);
	});
	it('never refreshes a released movie', () => {
		const released = { type: 'movie' as const, releaseDate: '2020-01-01', refreshedAt: T0 };
		expect(needsRefresh(released as never, T0 + 5e9)).toBe(false);
	});
	it('refreshes an unreleased movie only past the TTL', () => {
		const future = { type: 'movie' as const, releaseDate: '2030-01-01', refreshedAt: T0 };
		expect(needsRefresh(future as never, T0 + 1000)).toBe(false);
		expect(needsRefresh(future as never, T0 + 13 * 3600_000)).toBe(true);
	});
	it('treats an undated movie as unreleased (refreshes past the TTL)', () => {
		const undated = { type: 'movie' as const, releaseDate: null, refreshedAt: T0 };
		expect(needsRefresh(undated as never, T0 + 13 * 3600_000)).toBe(true);
	});
	it('refreshes an airing show only past the TTL', () => {
		expect(needsRefresh({ ...base, refreshedAt: T0 } as never, T0 + 1000)).toBe(false);
		expect(needsRefresh({ ...base, refreshedAt: T0 } as never, T0 + 13 * 3600_000)).toBe(true);
	});
	it('re-checks a finished show only once it is older than the window', () => {
		// The stale-season case: TMDB flipped a cached `Ended` show back to `Returning Series`.
		const ended = { type: 'show' as const, status: 'Ended', inProduction: false, refreshedAt: T0 };
		expect(needsRefresh(ended as never, T0 + 24 * 3600_000)).toBe(false);
		expect(needsRefresh(ended as never, T0 + SHOW_RECHECK_MS - 1)).toBe(false);
		expect(needsRefresh(ended as never, T0 + SHOW_RECHECK_MS)).toBe(true);
	});
	it('keeps refreshing an in-production show long inside the window', () => {
		expect(needsRefresh({ ...base, refreshedAt: T0 } as never, T0 + 2 * 86_400_000)).toBe(true);
	});
	it('never refreshes an unavailable title, whatever bucket it would otherwise fall in', () => {
		const gone = {
			type: 'movie' as const,
			releaseDate: '2030-01-01',
			refreshedAt: 0,
			unavailableAt: new Date(T0)
		};
		expect(needsRefresh(gone as never, T0 + 5e9)).toBe(false);
	});
});

describe('movieUnreleased', () => {
	it('treats an empty release date as no date, not as a date in the past', () => {
		expect(movieUnreleased('', T0)).toBe(movieUnreleased(null, T0));
		expect(movieUnreleased('', T0)).toBe(true);
		expect(movieUnreleased('2020-01-01', T0)).toBe(false);
	});
});

describe('refreshMedia', () => {
	it('fetches from TMDB and stores a linked movie row keyed by our id', async () => {
		const db = createTestDb();
		const { client, detailCalls } = movieStub();
		const row = await refreshMedia(db, client, 'tmdb', 'movie/603', T0);
		expect(row).toMatchObject({
			id: seedMediaId('tmdb', 'movie/603'),
			provider: 'tmdb',
			externalId: 'movie/603',
			source: 'linked',
			type: 'movie',
			title: 'The Matrix',
			titleNormalized: 'the matrix',
			backdropPath: '/backdrop.jpg',
			releaseDate: '1999-03-31',
			version: 1,
			refreshedAt: T0
		});
		expect(detailCalls()).toBe(1);
	});

	it('serves a cached movie without hitting TMDB again', async () => {
		const db = createTestDb();
		const { client, detailCalls } = movieStub();
		await refreshMedia(db, client, 'tmdb', 'movie/603', T0);
		await refreshMedia(db, client, 'tmdb', 'movie/603', T0 + 5e9);
		expect(detailCalls()).toBe(1);
	});

	it('stores seasons + episodes (with air dates) for a show', async () => {
		const db = createTestDb();
		const { client } = showStub();
		const row = await refreshMedia(db, client, 'tmdb', 'show/1396', T0);
		const id = row!.id;
		expect(row).toMatchObject({ type: 'show', status: 'Returning Series', inProduction: true });

		const seasonRows = await db.select().from(seasons).where(eq(seasons.mediaId, id));
		expect(seasonRows).toHaveLength(1);
		expect(seasonRows[0]).toMatchObject({ seasonNumber: 1, episodeCount: 2 });

		const episodeRows = await db.select().from(episodes).where(eq(episodes.mediaId, id));
		expect(episodeRows.map((e) => [e.seasonNumber, e.episodeNumber, e.airDate])).toEqual([
			[1, 1, '2026-01-01'],
			[1, 2, '2026-08-01']
		]);
	});

	it('persists every episode of a large show across insert chunks', async () => {
		// D1 caps a query at 100 bound params, so episode inserts are chunked; a show with more episodes than one chunk must still store them all.
		const db = createTestDb();
		const stub = showStub();
		for (let n = 3; n <= 40; n++) stub.addEpisode({ episodeNumber: n, airDate: '2026-01-01' });
		const row = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);
		const episodeRows = await db.select().from(episodes).where(eq(episodes.mediaId, row!.id));
		expect(episodeRows).toHaveLength(40);
	});

	it('within the TTL, returns the cached show without re-fetching', async () => {
		const db = createTestDb();
		const stub = showStub();
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0 + 1000);
		expect(stub.detailCalls()).toBe(1);
	});

	it('past the TTL, re-pulls and bumps version when a new episode aired', async () => {
		const db = createTestDb();
		const stub = showStub();
		const id = seedMediaId('tmdb', 'show/1396');
		const first = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);
		expect(first!.version).toBe(1);

		stub.addEpisode({ episodeNumber: 3, airDate: '2026-09-01' });
		const second = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0 + 13 * 3600_000);
		expect(stub.detailCalls()).toBe(2);
		expect(second!.version).toBe(2);
		const episodeRows = await db.select().from(episodes).where(eq(episodes.mediaId, id));
		expect(episodeRows).toHaveLength(3);
	});

	it('rethrows when the detail fetch fails, leaving the stored row stale', async () => {
		const db = createTestDb();
		const stub = showStub();
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);

		const failing = {
			getDetails: async () => {
				throw new Error('tmdb detail fetch failed');
			},
			getSeason: stub.client.getSeason
		};

		await expect(
			refreshMedia(db, failing, 'tmdb', 'show/1396', T0 + 13 * 3600_000)
		).rejects.toThrow('tmdb detail fetch failed');

		const [row] = await db
			.select()
			.from(media)
			.where(eq(media.id, seedMediaId('tmdb', 'show/1396')));
		expect(row.refreshedAt).toBe(T0);
	});

	it('marks the row unavailable when TMDB answers 404, instead of throwing', async () => {
		const db = createTestDb();
		const id = seedMediaId('tmdb', 'show/4242');
		await db.insert(media).values({
			id,
			provider: 'tmdb',
			externalId: 'show/4242',
			source: 'linked',
			type: 'show',
			title: 'Deleted Show',
			inProduction: true,
			version: 1,
			refreshedAt: 0
		});
		const deleted = {
			getDetails: async () => {
				throw new TmdbError('TMDB responded 404', 404);
			},
			getSeason: async () => ({ seasonNumber: 0, name: '', overview: '', episodes: [] })
		};

		const row = await refreshMedia(db, deleted, 'tmdb', 'show/4242', T0);

		expect(row!.unavailableAt?.getTime()).toBe(T0);
		// Client-visible, so the sync channel learns it through the version it already diffs on.
		expect(row!.version).toBe(2);
	});

	it('clears the marker and bumps version on a later successful refresh', async () => {
		const db = createTestDb();
		const id = seedMediaId('tmdb', 'movie/603');
		await db.insert(media).values({
			id,
			provider: 'tmdb',
			externalId: 'movie/603',
			source: 'linked',
			type: 'movie',
			title: 'The Matrix',
			releaseDate: '1999-03-31',
			version: 1,
			refreshedAt: T0,
			unavailableAt: new Date(T0)
		});
		const { client } = movieStub();

		// Forced: `needsRefresh` is false for an unavailable row, so nothing scheduled would ask again.
		const row = await refreshMedia(db, client, 'tmdb', 'movie/603', T0 + 1000, true);

		expect(row!.unavailableAt).toBeNull();
		expect(row!.version).toBe(2);
	});

	it('past the TTL, re-pulls but keeps version when nothing changed', async () => {
		const db = createTestDb();
		const stub = showStub();
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);
		const second = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0 + 13 * 3600_000);
		expect(stub.detailCalls()).toBe(2);
		expect(second!.version).toBe(1);
	});

	it('writes nothing to episodes/seasons when nothing changed past the TTL', async () => {
		const db = createTestDb();
		const stub = showStub();
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);

		const writes = trackWrites(db);
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0 + 13 * 3600_000);

		expect(writes.filter((w) => w.table === 'episodes' || w.table === 'seasons')).toEqual([]);
	});

	it('updates only the changed episode row, leaving others untouched', async () => {
		const db = createTestDb();
		const stub = showStub();
		const id = seedMediaId('tmdb', 'show/1396');
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);
		stub.updateEpisode(2, { airDate: '2026-08-15', name: 'E2 renamed' });

		const writes = trackWrites(db);
		const second = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0 + 13 * 3600_000);

		expect(second!.version).toBe(2);
		expect(writes.filter((w) => w.table === 'episodes')).toHaveLength(1);
		expect(writes.filter((w) => w.table === 'seasons')).toEqual([]);

		const rows = await db.select().from(episodes).where(eq(episodes.mediaId, id));
		expect(rows.find((r) => r.episodeNumber === 2)).toMatchObject({
			airDate: '2026-08-15',
			name: 'E2 renamed'
		});
		expect(rows.find((r) => r.episodeNumber === 1)).toMatchObject({
			airDate: '2026-01-01',
			name: 'E1'
		});
	});

	it('inserts a new episode without rewriting unchanged existing episodes', async () => {
		const db = createTestDb();
		const stub = showStub();
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);
		stub.addEpisode({ episodeNumber: 3, airDate: '2026-09-01' });

		const writes = trackWrites(db);
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0 + 13 * 3600_000);

		expect(writes.filter((w) => w.table === 'episodes')).toHaveLength(1);
	});

	it('deletes an episode that disappeared upstream', async () => {
		const db = createTestDb();
		const stub = showStub();
		const id = seedMediaId('tmdb', 'show/1396');
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);
		stub.removeEpisode(2);

		const second = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0 + 13 * 3600_000);

		expect(second!.version).toBe(2);
		const rows = await db.select().from(episodes).where(eq(episodes.mediaId, id));
		expect(rows.map((r) => r.episodeNumber)).toEqual([1]);
	});

	it('deletes a season that disappeared upstream, and its episodes with it', async () => {
		// No FK cascade from `seasons` to `episodes` (both just reference `media`), so the diff deletes both explicitly.
		const db = createTestDb();
		const stub = showStub();
		const id = seedMediaId('tmdb', 'show/1396');
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);
		await db.insert(seasons).values({
			mediaId: id,
			seasonNumber: 2,
			name: 'Season 2',
			overview: '',
			airDate: '2026-06-01',
			posterPath: null,
			episodeCount: 1
		});
		await db.insert(episodes).values({
			mediaId: id,
			seasonNumber: 2,
			episodeNumber: 1,
			name: 'S2E1',
			overview: '',
			airDate: '2026-06-01',
			runtime: 42,
			stillPath: null
		});

		const second = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0 + 13 * 3600_000);

		expect(second!.version).toBe(2);
		const seasonRows = await db.select().from(seasons).where(eq(seasons.mediaId, id));
		expect(seasonRows.map((r) => r.seasonNumber)).toEqual([1]);
		const episodeRows = await db.select().from(episodes).where(eq(episodes.mediaId, id));
		expect(episodeRows.map((r) => [r.seasonNumber, r.episodeNumber])).toEqual([
			[1, 1],
			[1, 2]
		]);
	});

	it('upserts only the changed season, leaving episodes untouched', async () => {
		const db = createTestDb();
		const stub = showStub();
		await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);
		stub.updateSeason({ overview: 'New synopsis' });

		const writes = trackWrites(db);
		const second = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0 + 13 * 3600_000);

		expect(second!.version).toBe(2);
		expect(writes.filter((w) => w.table === 'episodes')).toEqual([]);
		expect(writes.filter((w) => w.table === 'seasons')).toHaveLength(1);
	});

	it('prefers the season-endpoint overview over the thinner show-detail summary', async () => {
		const db = createTestDb();
		const stub = showStub();
		stub.updateSeason({ overview: 'Thin summary.' });
		stub.updateSeasonDetailOverview('The full season synopsis.');

		const result = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);

		expect(result).not.toBeNull();
		const seasonRows = await db.select().from(seasons).where(eq(seasons.mediaId, result!.id));
		expect(seasonRows[0]?.overview).toBe('The full season synopsis.');
	});

	it('falls back to the show-detail summary overview when the season endpoint has none', async () => {
		const db = createTestDb();
		const stub = showStub();
		stub.updateSeason({ overview: 'Thin summary.' });
		// seasonDetailOverview stays '' — TMDB's empty string for a season with no synopsis.

		const result = await refreshMedia(db, stub.client, 'tmdb', 'show/1396', T0);

		expect(result).not.toBeNull();
		const seasonRows = await db.select().from(seasons).where(eq(seasons.mediaId, result!.id));
		expect(seasonRows[0]?.overview).toBe('Thin summary.');
	});

	it('writes the primary and imdb alias and stamps imdb_checked_at', async () => {
		const db = createTestDb();
		const { client } = movieStub();

		const row = await refreshMedia(db, client, 'tmdb', 'movie/603', T0);

		expect(row!.imdbCheckedAt).toBe(T0);
		const aliases = await db
			.select()
			.from(mediaExternalIds)
			.where(eq(mediaExternalIds.mediaId, row!.id));
		expect(aliases.map((a) => [a.provider, a.externalId]).sort()).toEqual([
			['imdb', 'tt0133093'],
			['tmdb', 'movie/603']
		]);
	});

	it('writes only the primary alias when the payload carries no IMDb id', async () => {
		const db = createTestDb();
		const { client } = movieStub({ imdbId: null });

		const row = await refreshMedia(db, client, 'tmdb', 'movie/603', T0);

		// Still stamped: no IMDb id is an answer, so the backfill must not ask again.
		expect(row!.imdbCheckedAt).toBe(T0);
		const aliases = await db
			.select()
			.from(mediaExternalIds)
			.where(eq(mediaExternalIds.mediaId, row!.id));
		expect(aliases.map((a) => a.provider)).toEqual(['tmdb']);
	});

	it('does not duplicate alias rows on a re-refresh', async () => {
		const db = createTestDb();
		const { client } = movieStub();
		await refreshMedia(db, client, 'tmdb', 'movie/603', T0);

		await refreshMedia(db, client, 'tmdb', 'movie/603', T0 + 13 * 3600_000, true);

		const aliases = await db.select().from(mediaExternalIds);
		expect(aliases).toHaveLength(2);
	});

	it('writes no alias and leaves imdb_checked_at unset when the fetch fails', async () => {
		const db = createTestDb();
		const id = seedMediaId('tmdb', 'movie/603');
		await db
			.insert(media)
			.values({ id, externalId: 'movie/603', type: 'movie', title: 'The Matrix' });
		const failing = {
			getDetails: async () => {
				throw new Error('tmdb detail fetch failed');
			},
			getSeason: async () => ({ seasonNumber: 0, name: '', overview: '', episodes: [] })
		};

		await expect(refreshMedia(db, failing, 'tmdb', 'movie/603', T0)).rejects.toThrow(
			'tmdb detail fetch failed'
		);

		// A rate-limited title was never asked, so asking again must stay open.
		const [row] = await db.select().from(media).where(eq(media.id, id));
		expect(row.imdbCheckedAt).toBeNull();
		expect(await db.select().from(mediaExternalIds)).toEqual([]);
	});

	it('returns null for an unknown provider or malformed id without calling TMDB', async () => {
		const db = createTestDb();
		const { client, detailCalls } = movieStub();
		expect(await refreshMedia(db, client, 'tmdb', 'nope', T0)).toBeNull();
		// @ts-expect-error — exercising an unknown provider guard
		expect(await refreshMedia(db, client, 'omdb', 'movie/603', T0)).toBeNull();
		expect(detailCalls()).toBe(0);
	});

	it('bounds season fetches concurrency to SEASON_FETCH_CONCURRENCY', async () => {
		const db = createTestDb();
		let inFlight = 0;
		let maxInFlight = 0;
		let seasonCalls = 0;

		const sixSeasons: MediaDetail = {
			...movieDefaults,
			tmdbId: 9001,
			imdbId: null,
			type: 'show',
			title: 'Multi-Season',
			releaseDate: null,
			status: 'Returning Series',
			inProduction: true,
			firstAirDate: '2026-01-01',
			lastAirDate: null,
			seasons: Array.from({ length: 6 }, (_, i) => ({
				seasonNumber: i + 1,
				name: `Season ${i + 1}`,
				episodeCount: 1,
				airDate: '2026-01-01',
				posterPath: null,
				overview: ''
			}))
		};

		const client = {
			async getDetails(): Promise<MediaDetail> {
				return sixSeasons;
			},
			async getSeason(_id: number, seasonNumber: number): Promise<SeasonDetail> {
				seasonCalls += 1;
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((r) => setTimeout(r, 10));
				inFlight -= 1;
				return { seasonNumber, name: `Season ${seasonNumber}`, overview: '', episodes: [] };
			}
		};

		const row = await refreshMedia(db, client, 'tmdb', 'show/9001', T0);
		expect(row!.refreshedAt).toBe(T0);
		expect(seasonCalls).toBe(6);
		expect(maxInFlight).toBeLessThanOrEqual(4);
	});

	it('leaves no stale row if a season fetch fails on initial insert, allowing recovery', async () => {
		const db = createTestDb();
		let shouldFail = true;

		const twoSeasons: MediaDetail = {
			...movieDefaults,
			tmdbId: 9002,
			imdbId: null,
			type: 'show',
			title: 'Recovering Show',
			releaseDate: null,
			status: 'Returning Series',
			inProduction: true,
			firstAirDate: '2026-01-01',
			lastAirDate: null,
			seasons: [1, 2].map((seasonNumber) => ({
				seasonNumber,
				name: `Season ${seasonNumber}`,
				episodeCount: 1,
				airDate: '2026-01-01',
				posterPath: null,
				overview: ''
			}))
		};

		const client = {
			async getDetails(): Promise<MediaDetail> {
				return twoSeasons;
			},
			async getSeason(_id: number, seasonNumber: number): Promise<SeasonDetail> {
				if (shouldFail && seasonNumber === 2) {
					throw new TmdbError('season down', 503);
				}
				return { seasonNumber, name: `Season ${seasonNumber}`, overview: '', episodes: [] };
			}
		};

		await expect(refreshMedia(db, client, 'tmdb', 'show/9002', T0)).rejects.toThrow('season down');
		const [failedRow] = await db
			.select()
			.from(media)
			.where(eq(media.id, seedMediaId('tmdb', 'show/9002')));
		expect(failedRow).toBeUndefined();

		shouldFail = false;
		const recovered = await refreshMedia(db, client, 'tmdb', 'show/9002', T0 + 1000);
		expect(recovered!.refreshedAt).toBe(T0 + 1000);
	});
});
