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
