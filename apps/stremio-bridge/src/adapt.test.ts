import { describe, expect, it } from 'vitest';
import { adaptEntries } from './adapt';
import type { LibraryEntry } from './marquee';

const SERIES = 'tt0944947';
const MOVIE = 'tt0133093';

const entry = (overrides: Partial<LibraryEntry> = {}): LibraryEntry => ({
	imdbId: SERIES,
	tracking: { mediaId: 'media-1', status: 'watching', removed: false },
	media: { id: 'media-1', type: 'show' },
	episodes: [],
	...overrides
});

describe('a title Stremio cannot address', () => {
	// No alias is not a missing field: inventing an id would address a different title.
	it('skips it, and counts it', () => {
		const adapted = adaptEntries([entry({ imdbId: null }), entry({ imdbId: null })]);

		expect(adapted.titles).toEqual([]);
		expect(adapted.skipped).toEqual({ noImdbId: 2, noEpisodeState: 0 });
	});
});

describe('a movie', () => {
	it.each([
		['completed', [MOVIE]],
		['watching', []],
		['want_to_watch', []],
		['did_not_finish', []]
	] as const)('reads status %s as watched %s', (status, watched) => {
		const adapted = adaptEntries([
			entry({
				imdbId: MOVIE,
				media: { id: 'media-1', type: 'movie' },
				tracking: { mediaId: 'media-1', status, removed: false }
			})
		]);

		expect(adapted.titles).toEqual([
			{ id: MOVIE, type: 'movie', removed: false, watched: [...watched] }
		]);
	});

	// A movie has no per-episode rows at all, so null is its ordinary shape, not missing data.
	it('needs no episode state', () => {
		const adapted = adaptEntries([
			entry({ imdbId: MOVIE, media: { id: 'media-1', type: 'movie' }, episodes: null })
		]);

		expect(adapted.skipped).toEqual({ noImdbId: 0, noEpisodeState: 0 });
		expect(adapted.titles).toHaveLength(1);
	});
});

describe('a show', () => {
	const episodes = [
		{ season: 1, episode: 1, watched: true },
		{ season: 1, episode: 2, watched: false },
		{ season: 2, episode: 1, watched: true }
	];

	it('composes Stremio video keys from the coordinates it has, watched ones only', () => {
		const adapted = adaptEntries([entry({ episodes })]);

		expect(adapted.titles).toEqual([
			{
				id: SERIES,
				type: 'show',
				removed: false,
				watched: [`${SERIES}:1:1`, `${SERIES}:2:1`]
			}
		]);
	});

	// An empty array is the read model saying "no episode has been watched" — a fact.
	it('reads an empty episode list as nothing watched, not as a skip', () => {
		const adapted = adaptEntries([entry({ episodes: [] })]);

		expect(adapted.titles).toEqual([{ id: SERIES, type: 'show', removed: false, watched: [] }]);
		expect(adapted.skipped).toEqual({ noImdbId: 0, noEpisodeState: 0 });
	});

	// Null is "not told", which the merge cannot use: an empty set would say Marquee watched none,
	// and the progress it does hold would never reach Stremio.
	it('skips and counts a show whose episode state is missing', () => {
		const adapted = adaptEntries([entry({ episodes: null })]);

		expect(adapted.titles).toEqual([]);
		expect(adapted.skipped).toEqual({ noImdbId: 0, noEpisodeState: 1 });
	});

	it('carries the tombstone through', () => {
		const adapted = adaptEntries([
			entry({ episodes, tracking: { mediaId: 'media-1', status: 'completed', removed: true } })
		]);

		expect(adapted.titles[0]).toMatchObject({ removed: true });
	});
});

describe('timestamps', () => {
	const ADDED_MS = Date.UTC(2026, 6, 25, 10, 57, 23);
	const COMPLETED_MS = Date.UTC(2026, 6, 25, 10, 59, 3, 811);
	const EP1_MS = Date.UTC(2026, 7, 1, 20, 0, 0);
	const EP2_MS = Date.UTC(2026, 7, 5, 21, 30, 0);
	const UNWATCHED_MS = Date.UTC(2026, 7, 10, 12, 0, 0);

	it('derives addedAt and lastWatchedAt for completed movies and ignores non-completed statusUpdatedAt', () => {
		const adapted = adaptEntries([
			entry({
				imdbId: MOVIE,
				media: { id: 'media-1', type: 'movie' },
				tracking: {
					mediaId: 'media-1',
					status: 'completed',
					removed: false,
					addedAt: ADDED_MS,
					statusUpdatedAt: COMPLETED_MS
				},
				episodes: null
			}),
			entry({
				imdbId: 'tt0068646',
				media: { id: 'media-2', type: 'movie' },
				tracking: {
					mediaId: 'media-2',
					status: 'watching',
					removed: false,
					addedAt: ADDED_MS,
					statusUpdatedAt: COMPLETED_MS
				},
				episodes: null
			}),
			entry({
				imdbId: 'tt0111161',
				media: { id: 'media-3', type: 'movie' },
				tracking: {
					mediaId: 'media-3',
					status: 'completed',
					removed: false,
					addedAt: 0,
					statusUpdatedAt: 0
				},
				episodes: null
			})
		]);

		expect(adapted.titles).toEqual([
			{
				id: MOVIE,
				type: 'movie',
				removed: false,
				watched: [MOVIE],
				addedAt: new Date(ADDED_MS).toISOString(),
				lastWatchedAt: new Date(COMPLETED_MS).toISOString()
			},
			{
				id: 'tt0068646',
				type: 'movie',
				removed: false,
				watched: [],
				addedAt: new Date(ADDED_MS).toISOString()
			},
			{
				id: 'tt0111161',
				type: 'movie',
				removed: false,
				watched: ['tt0111161']
			}
		]);
	});

	it('derives show lastWatchedAt from the latest watched episode only', () => {
		const adapted = adaptEntries([
			entry({
				tracking: {
					mediaId: 'media-1',
					status: 'watching',
					removed: false,
					addedAt: ADDED_MS
				},
				episodes: [
					{ season: 1, episode: 1, watched: true, updatedAt: EP1_MS },
					{ season: 1, episode: 2, watched: true, updatedAt: EP2_MS },
					{ season: 1, episode: 3, watched: false, updatedAt: UNWATCHED_MS }
				]
			})
		]);

		expect(adapted.titles[0]).toEqual({
			id: SERIES,
			type: 'show',
			removed: false,
			watched: [`${SERIES}:1:1`, `${SERIES}:1:2`],
			addedAt: new Date(ADDED_MS).toISOString(),
			lastWatchedAt: new Date(EP2_MS).toISOString()
		});
	});
});
