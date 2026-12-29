import { describe, expect, it } from 'vitest';
import type { MarqueeTitle } from './reconcile';
import {
	CHANGED_IDS_MAX,
	STREMIO_INDEX_VERSION,
	type StremioIndex,
	type StremioIndexEntry,
	changedIds,
	readIndexRecord,
	stremioMetaChanged,
	stremioSide
} from './stremio-index';
import { type LibraryItem, libraryItem } from './testing/stremio';

const MOVIE = 'tt0133093';
const OTHER = 'tt0944947';
const MTIME = Date.parse('2024-01-01T00:00:00.000Z');

const entry = (overrides: Partial<StremioIndexEntry> = {}): StremioIndexEntry => ({
	mtime: MTIME,
	type: 'movie',
	removed: false,
	temp: false,
	watched: '',
	video_id: MOVIE,
	timesWatched: 0,
	flaggedWatched: 0,
	...overrides
});

const title = (overrides: Partial<MarqueeTitle> = {}): MarqueeTitle => ({
	id: MOVIE,
	type: 'movie',
	removed: false,
	watched: [],
	...overrides
});

describe('the stored map', () => {
	it('uses version 2 and rejects legacy version 1 records', () => {
		expect(STREMIO_INDEX_VERSION).toBe(2);
		expect(readIndexRecord({ version: 1, items: { [MOVIE]: entry() } })).toBeNull();
	});

	it('round-trips a record it wrote', () => {
		const items: StremioIndex = { [MOVIE]: entry() };
		const stored = { version: STREMIO_INDEX_VERSION, items };

		expect(readIndexRecord(stored)).toEqual(items);
	});

	// Storage is the one thing a version cannot migrate on its own: serving a map that cannot say what
	// the merge reads would make the pass record agreement for items it never looked at.
	it.each([
		['absent', null],
		['not an object', '{"version":1}'],
		['a different version', { version: STREMIO_INDEX_VERSION + 1, items: { [MOVIE]: entry() } }],
		['no items', { version: STREMIO_INDEX_VERSION }],
		['an entry that is not one', { version: STREMIO_INDEX_VERSION, items: { [MOVIE]: 'x' } }],
		[
			'an entry missing a field the merge reads',
			{ version: STREMIO_INDEX_VERSION, items: { [MOVIE]: { mtime: MTIME } } }
		],
		[
			'an entry with a non-string type',
			{ version: STREMIO_INDEX_VERSION, items: { [MOVIE]: entry({ type: 123 as never }) } }
		],
		[
			'an entry with an empty type',
			{ version: STREMIO_INDEX_VERSION, items: { [MOVIE]: entry({ type: '' }) } }
		]
	])('refuses %s', (_case, stored) => {
		expect(readIndexRecord(stored)).toBeNull();
	});

	it('accepts non-core Stremio string item types so they round-trip through the index', () => {
		const items: StremioIndex = {
			tt1: entry({ type: 'other' }),
			tt2: entry({ type: 'anime' })
		};
		expect(readIndexRecord({ version: STREMIO_INDEX_VERSION, items })).toEqual(items);
	});
});

describe('what a pass reads by id', () => {
	const snapshot = () => ({ [MOVIE]: { removed: false, watched: [] } });

	it('asks for nothing when every marker matches', () => {
		expect(changedIds({ [MOVIE]: entry() }, [[MOVIE, MTIME]], [], snapshot())).toEqual([]);
	});

	it('asks for the ids Stremio has marked, including ones the map has never seen', () => {
		const previous: StremioIndex = { [MOVIE]: entry(), [OTHER]: entry({ mtime: MTIME - 1 }) };

		expect(
			changedIds(
				previous,
				[
					[MOVIE, MTIME],
					[OTHER, MTIME],
					['tt0000001', MTIME]
				],
				[],
				{}
			)
		).toEqual([OTHER, 'tt0000001']);
	});

	// A put replaces the whole item, so a title Marquee has moved has to be one the pass actually read
	// — Stremio's own marker says nothing about what Marquee has to push.
	it.each([
		['a tombstone Marquee added', title({ removed: true }), { removed: false, watched: [] }],
		['a watch Marquee recorded', title({ watched: ['tt0133093'] }), { removed: false, watched: [] }]
	])('asks for a title with %s', (_case, moved, agreed) => {
		expect(
			changedIds({ [MOVIE]: entry() }, [[MOVIE, MTIME]], [moved], { [MOVIE]: agreed })
		).toEqual([MOVIE]);
	});

	// A `temp` item is written whenever it is agreed on, to promote it into the user's library.
	it('asks for a played-but-unlisted item even when both sides agree', () => {
		const previous = { [MOVIE]: entry({ temp: true }) };

		expect(changedIds(previous, [[MOVIE, MTIME]], [title()], snapshot())).toEqual([MOVIE]);
	});

	it('asks for nothing when Marquee has not moved and no marker did', () => {
		expect(changedIds({ [MOVIE]: entry() }, [[MOVIE, MTIME]], [title()], snapshot())).toEqual([]);
	});

	it('asks for nothing when Marquee only un-watched a bit (retained by union)', () => {
		const watchedSnapshot = { [MOVIE]: { removed: false, watched: [MOVIE] } };
		expect(
			changedIds(
				{ [MOVIE]: entry({ watched: MOVIE }) },
				[[MOVIE, MTIME]],
				[title()],
				watchedSnapshot
			)
		).toEqual([]);
	});

	it('asks for a legacy movie write whose watched bitfield needs upgrading to timesWatched', () => {
		const previous = {
			[MOVIE]: entry({ watched: `${MOVIE}:1:eJxjAAABAAAB`, timesWatched: 0, flaggedWatched: 0 })
		};
		const watchedSnapshot = { [MOVIE]: { removed: false, watched: [MOVIE] } };

		expect(
			changedIds(previous, [[MOVIE, MTIME]], [title({ watched: [MOVIE] })], watchedSnapshot)
		).toEqual([MOVIE]);
	});

	it('gives up on the id list past the cap, rather than reading part of the library', () => {
		const meta = Array.from({ length: CHANGED_IDS_MAX + 1 }, (_, index): [string, number] => [
			`tt${index}`,
			MTIME
		]);

		expect(changedIds({}, meta, [], {})).toBeNull();
		expect(changedIds({}, meta.slice(0, CHANGED_IDS_MAX), [], {})).toHaveLength(CHANGED_IDS_MAX);
	});
});

describe('stremioMetaChanged', () => {
	it('returns true when there is no stored index', () => {
		expect(stremioMetaChanged(null, [])).toBe(true);
	});

	it('returns false when every id and mtime matches', () => {
		expect(
			stremioMetaChanged(
				{ [MOVIE]: entry(), [OTHER]: entry({ mtime: MTIME + 5, type: 'series' }) },
				[
					[MOVIE, MTIME],
					[OTHER, MTIME + 5]
				]
			)
		).toBe(false);
	});

	it('returns true when an item is added, removed, or its mtime changes', () => {
		const previous = { [MOVIE]: entry() };
		expect(stremioMetaChanged(previous, [[MOVIE, MTIME + 1]])).toBe(true);
		expect(
			stremioMetaChanged(previous, [
				[MOVIE, MTIME],
				[OTHER, MTIME]
			])
		).toBe(true);
		expect(stremioMetaChanged(previous, [])).toBe(true);
		expect(stremioMetaChanged(previous, [[OTHER, MTIME]])).toBe(true);
	});

	it('deduplicates repeated ids in meta before comparing against the stored map', () => {
		const previous = { [MOVIE]: entry() };
		expect(
			stremioMetaChanged(previous, [
				[MOVIE, MTIME],
				[MOVIE, MTIME]
			])
		).toBe(false);
	});
});

describe('the side a pass records', () => {
	const item = (id: string, overrides: Partial<LibraryItem> = {}): LibraryItem =>
		libraryItem({ _id: id, name: `${id} name`, ...overrides });

	it('keeps the map for an id it did not read, so the rest of Stremio is not absent', () => {
		const previous: StremioIndex = { [MOVIE]: entry(), [OTHER]: entry({ watched: 'field' }) };
		const { index, items } = stremioSide(
			previous,
			[
				[MOVIE, MTIME],
				[OTHER, MTIME]
			],
			[item(MOVIE)]
		);

		expect(index[OTHER]).toMatchObject({ mtime: MTIME, watched: 'field' });
		expect(items).toContainEqual({
			_id: OTHER,
			type: 'movie',
			temp: false,
			removed: false,
			state: {
				watched: 'field',
				video_id: MOVIE,
				timesWatched: 0,
				flaggedWatched: 0
			}
		});
	});

	it('drops an id the change index no longer lists', () => {
		const previous: StremioIndex = { [MOVIE]: entry(), [OTHER]: entry() };
		const { index, items } = stremioSide(previous, [[MOVIE, MTIME]], [item(MOVIE)]);

		expect(Object.keys(index)).toEqual([MOVIE]);
		expect(items.map(({ _id }) => _id)).toEqual([MOVIE]);
	});

	// A full pull's map is built from the library alone: an id the meta index still names but the read
	// did not return is gone, not carried over from the map the pass did not trust.
	it('ignores the map entirely for a full pull', () => {
		const { index } = stremioSide(null, [[OTHER, MTIME]], [item(MOVIE)]);

		expect(Object.keys(index)).toEqual([MOVIE]);
		expect(index[MOVIE]).toMatchObject({ mtime: 0, type: 'movie' });
	});

	it('keeps the whole item for the merge, because a put over it must not be narrowed', () => {
		const full = item(MOVIE);

		expect(stremioSide(null, [[MOVIE, MTIME]], [full]).items).toEqual([full]);
	});

	it('coerces non-core types, missing booleans, and non-numeric mtimes into valid index entries', () => {
		const rawOther = {
			_id: 'tt-other',
			name: 'Other item',
			type: 'other',
			state: { watched: null as unknown as string, video_id: undefined as unknown as string }
		} as unknown as LibraryItem;
		const { index } = stremioSide(
			null,
			[['tt-other', 'not-a-number' as unknown as number]],
			[rawOther]
		);

		expect(readIndexRecord({ version: STREMIO_INDEX_VERSION, items: index })).toEqual({
			'tt-other': {
				mtime: 0,
				type: 'other',
				removed: false,
				temp: false,
				watched: '',
				video_id: '',
				timesWatched: 0,
				flaggedWatched: 0
			}
		});
	});
});
