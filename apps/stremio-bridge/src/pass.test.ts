import { describe, expect, it } from 'vitest';
import { type CatalogueMisses, MISS_TTL_MS } from './cinemeta';
import type { LibraryEntry } from './marquee';
import {
	CATALOGUE_LOOKUPS_MAX,
	CONFLICT_SAMPLE_MAX,
	type MissStore,
	type OrderingStore,
	type StremioIndexStore,
	orderingsToFetch,
	reconcilePass,
	seriesIds
} from './pass';
import type { Snapshot } from './reconcile';
import { CHANGED_IDS_MAX, type StremioIndex, stremioSide } from './stremio-index';
import { cinemetaApi } from './testing/cinemeta';
import {
	type LibraryItem,
	libraryItem,
	stremioAccountApi,
	watchedBitfield
} from './testing/stremio';

const SERIES = 'tt0944947';
const OTHER_SERIES = 'tt0903747';
const MOVIE = 'tt0133093';
const KEYS = [`${SERIES}:1:1`, `${SERIES}:1:2`, `${SERIES}:1:3`];
const OTHER_KEYS = [`${OTHER_SERIES}:1:1`];
const bitfield = watchedBitfield(KEYS);

const API = 'https://api.strem.io/api';
const CATALOGUE = 'https://v3-cinemeta.strem.io';
const AUTH_KEY = 'marquee-test-auth-key';

const keysFor = (id: string): string[] => (id === SERIES ? KEYS : OTHER_KEYS);

/** A series exactly as Stremio stores one: its bitfield indexed by the catalogue above. */
function seriesItem(id = SERIES, watched: string[] = [], keys = keysFor(id)): LibraryItem {
	const base = libraryItem({ _id: id, name: 'Breaking Bad', type: 'series' });

	return {
		...base,
		state: {
			...base.state,
			video_id: keys[0] ?? id,
			watched: watchedBitfield(keys).encode(watched)
		}
	};
}

const entry = (overrides: Partial<LibraryEntry> = {}): LibraryEntry => ({
	imdbId: SERIES,
	tracking: { mediaId: 'media-1', status: 'watching', removed: false },
	media: { id: 'media-1', type: 'show' },
	episodes: [{ season: 1, episode: 1, watched: true }],
	...overrides
});

/** Marquee's side of a movie, which carries no episode state and whose status is its watched bit. */
const movieEntry = (overrides: Partial<LibraryEntry> = {}): LibraryEntry => ({
	imdbId: MOVIE,
	tracking: { mediaId: 'media-2', status: 'completed', removed: false },
	media: { id: 'media-2', type: 'movie' },
	episodes: null,
	...overrides
});

/** The item a pass wrote to Stremio, as Stremio stores it. */
function written(account: { requests: { url: string; body: Record<string, unknown> }[] }) {
	const puts = account.requests.filter(({ url }) => url.endsWith('/datastorePut'));
	return puts.flatMap(({ body }) => (body.changes ?? []) as LibraryItem[]);
}

/** What each `datastoreGet` asked for: `{ all: true }`, or the ids — never both. */
function reads(account: { requests: { url: string; body: Record<string, unknown> }[] }) {
	return account.requests
		.filter(({ url }) => url.endsWith('/datastoreGet'))
		.map(({ body }) => (body.all === true ? { all: true } : { ids: body.ids }));
}

/** The map a full pull would have recorded for these items: the marker Stremio answers. */
function indexOf(items: LibraryItem[]): StremioIndex {
	const meta = items.map((item): [string, number] => [item._id, Date.parse(item._mtime ?? '')]);
	return stremioSide(null, meta, items).index;
}

/** Marquee's two calls, routed by method: the paged read, then the batch of commands. */
function marqueeApi(options: { entries?: LibraryEntry[]; status?: number } = {}) {
	const requests: { method: string; body: unknown }[] = [];

	const fetcher = {
		fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const method = init?.method ?? 'GET';
			requests.push({ method, body: init?.body ? JSON.parse(String(init.body)) : null });

			if (options.status !== undefined)
				return Response.json({ title: 'Unauthorized' }, { status: options.status });
			if (method === 'GET')
				return Response.json({ entries: options.entries ?? [], nextCursor: null });

			return Response.json({ applied: 1, unchanged: 0, failed: [] });
		}
	} as unknown as Fetcher;

	return { fetcher, requests };
}

/** The map the last pass recorded, so `index()` after a pass is what it chose to record. */
function memoryIndex(initial: StremioIndex | null = null) {
	let items = initial;

	const store: StremioIndexStore = {
		read: async () => items,
		write: async (index) => {
			items = index;
		}
	};

	return { store, index: () => items };
}

function memoryOrderings(initial: Record<string, string[]> = {}) {
	const orderings = new Map(Object.entries(initial));

	const store: OrderingStore = {
		read: async (ids) =>
			new Map(ids.filter((id) => orderings.has(id)).map((id) => [id, orderings.get(id)!])),
		write: async (written) => {
			for (const [id, keys] of written) orderings.set(id, keys);
		},
		drop: async (ids) => {
			for (const id of ids) orderings.delete(id);
		}
	};

	return { store, orderings };
}

/** The miss store a pass writes to, and what it holds, so a test reads what the next pass would. */
function memoryMisses(initial: CatalogueMisses = {}) {
	let items = initial;

	const store: MissStore = {
		read: async () => items,
		write: async (next) => {
			items = next;
		}
	};

	return { store, misses: () => items };
}

interface PassOptions {
	items?: LibraryItem[];
	entries?: LibraryEntry[];
	snapshot?: Snapshot;
	series?: Record<string, string[]>;
	movies?: string[];
	names?: Record<string, string>;
	/** Ids the catalogue answers 500 for: an outage, not an answer. */
	errors?: string[];
	known?: Record<string, string[]>;
	/** The misses the last pass recorded; absent is a handle that has never recorded one. */
	misses?: CatalogueMisses;
	marqueeStatus?: number;
	dryRun?: boolean;
	/** The map the last pass recorded; absent is a handle that has never recorded one. */
	index?: StremioIndex;
}

/** One pass over in-memory Stremio, Cinemeta and Marquee. */
function run(options: PassOptions = {}) {
	const account = stremioAccountApi({ authKey: AUTH_KEY, items: options.items ?? [] });
	const catalogue = cinemetaApi({
		series: options.series ?? { [SERIES]: KEYS, [OTHER_SERIES]: OTHER_KEYS },
		movies: options.movies,
		names: options.names,
		errors: options.errors
	});
	const marquee = marqueeApi({ entries: options.entries ?? [], status: options.marqueeStatus });
	const { store, orderings } = memoryOrderings(options.known);
	const { store: missStore, misses } = memoryMisses(options.misses);
	const index = memoryIndex(options.index ?? null);

	const pass = reconcilePass({
		snapshot: options.snapshot ?? {},
		orderings: store,
		misses: missStore,
		stremioIndex: index.store,
		stremio: { stremioApi: API, authKey: AUTH_KEY, fetchImpl: account.fetch },
		cinemeta: { cinemetaApi: CATALOGUE, fetchImpl: catalogue.fetch },
		marquee: { fetcher: marquee.fetcher, token: 'mqr_test' },
		dryRun: options.dryRun
	});

	return { pass, account, catalogue, marquee, orderings, misses, index: index.index };
}

describe('what a pass writes', () => {
	it('puts a Marquee change into Stremio, as the whole item it read', async () => {
		const { pass, account } = run({
			items: [seriesItem(SERIES, [KEYS[0]])],
			entries: [entry({ episodes: [{ season: 1, episode: 3, watched: true }] })],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		const result = await pass;
		const put = account.requests.find(({ url }) => url.endsWith('/datastorePut'))?.body as {
			changes: LibraryItem[];
		};

		// `datastorePut` replaces, so the write carries every field the merge did not decide.
		expect(put.changes[0]).toMatchObject({ _id: SERIES, name: 'Breaking Bad', type: 'series' });
		expect(bitfield.decode(put.changes[0]?.state.watched ?? '')).toEqual([KEYS[0], KEYS[2]]);
		expect(result.counts).toEqual({ applied: 1, created: 0, conflicted: 0, skipped: 0 });
		expect(result.snapshot?.[SERIES]).toEqual({ removed: false, watched: [KEYS[0], KEYS[2]] });
	});

	it('tells Marquee about a title only Stremio has, without inventing an id', async () => {
		const { pass, marquee } = run({
			items: [libraryItem({ _id: MOVIE, name: 'The Matrix', state: { watched: [MOVIE] } })]
		});

		const result = await pass;
		const batch = marquee.requests.find(({ method }) => method === 'POST');

		expect(batch?.body).toEqual({
			items: [{ type: 'movie', id: MOVIE, removed: false, status: 'completed' }]
		});
		expect(result.counts).toEqual({ applied: 1, created: 0, conflicted: 0, skipped: 0 });
	});

	it('writes nothing when both sides already agree', async () => {
		const { pass, account, marquee } = run({
			items: [seriesItem(SERIES, [KEYS[0]])],
			entries: [entry()],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		const result = await pass;

		expect(account.requests.some(({ url }) => url.endsWith('/datastorePut'))).toBe(false);
		expect(marquee.requests.some(({ method }) => method === 'POST')).toBe(false);
		expect(result.counts.applied).toBe(0);
	});

	it('counts the titles the merge never saw', async () => {
		const { pass } = run({ entries: [entry({ imdbId: null }), entry({ episodes: null })] });

		expect((await pass).counts).toEqual({ applied: 0, created: 0, conflicted: 0, skipped: 2 });
	});
});

describe('reading Stremio by id', () => {
	const agreed: Snapshot = {
		[SERIES]: { removed: false, watched: [KEYS[0]] },
		[OTHER_SERIES]: { removed: false, watched: [OTHER_KEYS[0]] }
	};

	/** Marquee's row for the second series, which the first test's `entry()` does not cover. */
	const other = entry({
		imdbId: OTHER_SERIES,
		tracking: { mediaId: 'media-3', status: 'watching', removed: false },
		media: { id: 'media-3', type: 'show' },
		episodes: [{ season: 1, episode: 1, watched: true }]
	});

	/** Both sides in agreement, so any write a test sees is the one it asked for. */
	const library = () => [seriesItem(SERIES, [KEYS[0]]), seriesItem(OTHER_SERIES, [OTHER_KEYS[0]])];

	// A handle that has never recorded a map has nothing to trust, so its first pass is the full read
	// — and the map it records is what makes every pass after it a delta.
	it('reads the whole library when there is no map yet', async () => {
		const items = library();
		const { pass, account, index } = run({
			items,
			entries: [entry(), other],
			snapshot: agreed
		});

		await pass;

		expect(reads(account)).toEqual([{ all: true }]);
		expect(index()).toEqual(indexOf(items));
	});

	// The point of the change index: a settled library costs one metadata call and no library read.
	it('asks for no items at all when nothing in Stremio moved', async () => {
		const items = library();
		const { pass, account, index } = run({
			items,
			entries: [entry(), other],
			snapshot: agreed,
			index: indexOf(items)
		});

		expect((await pass).counts.applied).toBe(0);
		expect(reads(account)).toEqual([]);
		// Recorded as read, so the next pass is a delta against exactly this.
		expect(index()).toEqual(indexOf(items));
	});

	it('asks for exactly the ids whose marker moved', async () => {
		const items = library();
		const moved = [{ ...items[0]!, _mtime: '2024-02-01T00:00:00.000Z' }, items[1]!];
		const { pass, account } = run({
			items: moved,
			entries: [entry(), other],
			snapshot: agreed,
			index: indexOf(items)
		});

		await pass;

		expect(reads(account)).toEqual([{ ids: [SERIES] }]);
	});

	// A `datastorePut` replaces the record, so a title the merge may write has to be one the pass read:
	// Stremio not having moved says nothing about what Marquee has to push.
	it('asks for a title Marquee moved, and puts the whole item it read', async () => {
		const items = library();
		const { pass, account } = run({
			items,
			entries: [
				entry(),
				entry({
					imdbId: OTHER_SERIES,
					tracking: { mediaId: 'media-3', status: 'watching', removed: true },
					media: { id: 'media-3', type: 'show' },
					episodes: [{ season: 1, episode: 1, watched: true }]
				})
			],
			snapshot: agreed,
			index: indexOf(items)
		});

		await pass;

		expect(reads(account)).toEqual([{ ids: [OTHER_SERIES] }]);
		expect(written(account)[0]).toMatchObject({
			_id: OTHER_SERIES,
			name: 'Breaking Bad',
			removed: true
		});
		expect(Date.parse(written(account)[0]?._mtime ?? '')).toBeGreaterThan(
			Date.parse('2024-01-01T00:00:00.000Z')
		);
	});

	it('does not conflict on Pass 2 after datastorePut updates stremio-index', async () => {
		const account = stremioAccountApi({ authKey: AUTH_KEY, items: library() });
		const catalogue = cinemetaApi({ series: { [SERIES]: KEYS, [OTHER_SERIES]: OTHER_KEYS } });
		const entries = [
			entry(),
			entry({
				imdbId: OTHER_SERIES,
				tracking: { mediaId: 'media-3', status: 'watching', removed: true },
				media: { id: 'media-3', type: 'show' },
				episodes: [{ season: 1, episode: 1, watched: true }]
			})
		];
		const { store: orderings } = memoryOrderings({ [SERIES]: KEYS, [OTHER_SERIES]: OTHER_KEYS });
		const { store: missStore } = memoryMisses();
		const index = memoryIndex(indexOf(library()));

		const pass1 = await reconcilePass({
			snapshot: agreed,
			orderings,
			misses: missStore,
			stremioIndex: index.store,
			stremio: { stremioApi: API, authKey: AUTH_KEY, fetchImpl: account.fetch },
			cinemeta: { cinemetaApi: CATALOGUE, fetchImpl: catalogue.fetch },
			marquee: { fetcher: marqueeApi({ entries }).fetcher, token: 'mqr_test' }
		});
		expect(pass1.counts).toEqual({ applied: 1, created: 0, conflicted: 0, skipped: 0 });

		account.requests.length = 0;
		const pass2 = await reconcilePass({
			snapshot: pass1.snapshot ?? {},
			orderings,
			misses: missStore,
			stremioIndex: index.store,
			stremio: { stremioApi: API, authKey: AUTH_KEY, fetchImpl: account.fetch },
			cinemeta: { cinemetaApi: CATALOGUE, fetchImpl: catalogue.fetch },
			marquee: { fetcher: marqueeApi({ entries }).fetcher, token: 'mqr_test' }
		});
		expect(pass2.counts).toEqual({ applied: 0, created: 0, conflicted: 0, skipped: 0 });
		expect(reads(account)).toEqual([]);
		expect(written(account)).toEqual([]);
	});

	it('drops an id the change index no longer lists, so the merge sees it gone', async () => {
		const items = library();
		const { pass, index } = run({
			items: items.filter((item) => item._id !== OTHER_SERIES),
			entries: [entry()],
			snapshot: agreed,
			index: indexOf(items)
		});

		const result = await pass;

		expect(Object.keys(index() ?? {})).toEqual([SERIES]);
		// Gone from both sides, so the agreement for it is history nobody can act on.
		expect(result.snapshot?.[OTHER_SERIES]).toBeUndefined();
	});

	// Past the cap a targeted read would be a partial one, and recording it would leave every id it
	// never fetched out of the map for ever — so the whole library is read instead.
	it('reads the whole library when the change set is over the cap', async () => {
		const many = Array.from({ length: CHANGED_IDS_MAX + 1 }, (_, index) =>
			libraryItem({ _id: `tt${10_000_000 + index}` })
		);
		const stale = Object.fromEntries(
			Object.entries(indexOf(many)).map(([id, entry]) => [id, { ...entry, mtime: entry.mtime - 1 }])
		);
		const { pass, account, index } = run({ items: many, index: stale });

		await pass;

		expect(reads(account)).toEqual([{ all: true }]);
		expect(Object.keys(index() ?? {})).toHaveLength(many.length);
	});
});

describe('adding a title only Marquee has', () => {
	// `datastorePut` replaces, and a create has no item to echo, so the whole item is supplied here —
	// from the catalogue, which is what Stremio itself would render.
	it('creates the item from the catalogue, with the bitfield Marquee holds', async () => {
		const addedAtMs = Date.UTC(2026, 6, 25, 10, 57, 23);
		const completedAtMs = Date.UTC(2026, 6, 25, 10, 59, 3, 811);
		const { pass, account } = run({
			entries: [
				movieEntry({
					tracking: {
						mediaId: 'media-2',
						status: 'completed',
						removed: false,
						addedAt: addedAtMs,
						statusUpdatedAt: completedAtMs
					}
				})
			],
			movies: [MOVIE],
			names: { [MOVIE]: 'The Matrix' }
		});

		const result = await pass;
		const [item] = written(account);

		expect(item).toMatchObject({
			_id: MOVIE,
			name: 'The Matrix',
			type: 'movie',
			posterShape: 'poster',
			removed: false,
			temp: false,
			_ctime: new Date(addedAtMs).toISOString()
		});
		expect(item?.poster).toContain(MOVIE);
		expect(item?.state.video_id).toBe(MOVIE);
		expect(item?.state).toMatchObject({
			watched: '',
			timeWatched: 0,
			timeOffset: 0,
			overallTimeWatched: 0,
			timesWatched: 1,
			flaggedWatched: 1,
			duration: 0,
			lastWatched: new Date(completedAtMs).toISOString()
		});
		expect(result.writtenMeta).toEqual([[MOVIE, Date.parse(item!._mtime ?? '')]]);
		expect(result.counts).toEqual({ applied: 1, created: 1, conflicted: 0, skipped: 0 });
		// An agreement, because Stremio now holds the item: the next pass reads it and writes nothing.
		expect(result.snapshot?.[MOVIE]).toEqual({ removed: false, watched: [MOVIE] });

		const again = run({ items: [item!], entries: [movieEntry()], snapshot: result.snapshot ?? {} });

		const againResult = await again.pass;
		expect(againResult.counts).toEqual({
			applied: 0,
			created: 0,
			conflicted: 0,
			skipped: 0
		});
		expect(againResult.writtenMeta).toEqual([]);
		expect(written(again.account)).toEqual([]);
	});

	it('creates an unwatched movie with zero completion counters and empty watched field', async () => {
		const { pass, account } = run({
			entries: [
				movieEntry({ tracking: { mediaId: 'media-2', status: 'want_to_watch', removed: false } })
			],
			movies: [MOVIE],
			names: { [MOVIE]: 'The Matrix' }
		});

		const result = await pass;
		const [item] = written(account);

		expect(item?.state).toMatchObject({
			watched: '',
			video_id: MOVIE,
			timesWatched: 0,
			flaggedWatched: 0
		});
		expect(result.counts).toEqual({ applied: 1, created: 1, conflicted: 0, skipped: 0 });
	});

	it('creates a series against the ordering it looked up, and keeps that ordering', async () => {
		const addedAtMs = Date.UTC(2026, 6, 1, 8, 0, 0);
		const epWatchedMs = Date.UTC(2026, 6, 10, 21, 15, 0);
		const { pass, account, catalogue, orderings } = run({
			entries: [
				entry({
					tracking: {
						mediaId: 'media-1',
						status: 'watching',
						removed: false,
						addedAt: addedAtMs
					},
					episodes: [{ season: 1, episode: 3, watched: true, updatedAt: epWatchedMs }]
				})
			],
			names: { [SERIES]: 'Game of Thrones' }
		});

		const result = await pass;
		const [item] = written(account);

		expect(item).toMatchObject({
			_id: SERIES,
			name: 'Game of Thrones',
			type: 'series',
			_ctime: new Date(addedAtMs).toISOString()
		});
		expect(item?.state).toMatchObject({
			timeWatched: 0,
			timeOffset: 0,
			overallTimeWatched: 0,
			timesWatched: 0,
			flaggedWatched: 0,
			duration: 0,
			lastWatched: new Date(epWatchedMs).toISOString()
		});
		// A series is indexed by the catalogue's ordering, not by its own id.
		expect(watchedBitfield(KEYS).decode(item?.state.watched ?? '')).toEqual([KEYS[2]]);
		expect(result.writtenMeta).toEqual([[SERIES, Date.parse(item!._mtime ?? '')]]);
		expect(result.counts.created).toBe(1);
		expect(catalogue.requests).toEqual([`${CATALOGUE}/meta/series/${SERIES}.json`]);
		// Kept, so a series added here never costs a second look-up on the next pass.
		expect(orderings.get(SERIES)).toEqual(KEYS);
	});

	// Star Wars: Starfighter has a TMDB entry and no Cinemeta one: nothing to render, so nothing to add.
	it('skips a title the catalogue does not carry, without writing or conflicting', async () => {
		const { pass, account } = run({ entries: [movieEntry()] });

		const result = await pass;

		expect(written(account)).toEqual([]);
		expect(result.counts).toEqual({ applied: 0, created: 0, conflicted: 0, skipped: 1 });
		// No item, so nothing is agreed on: the next pass plans the same create.
		expect(result.snapshot).toEqual({});
	});

	// Never a bitfield with nothing in it: without the ordering the watched set has nowhere to sit.
	it('conflicts on a series the catalogue lists no videos for, and caches it as a miss', async () => {
		const first = run({ entries: [entry()], series: { [SERIES]: [] } });

		const firstResult = await first.pass;

		expect(written(first.account)).toEqual([]);
		expect(firstResult.counts).toEqual({ applied: 0, created: 0, conflicted: 1, skipped: 0 });
		expect(firstResult.snapshot).toEqual({});

		const second = run({ entries: [entry()], series: { [SERIES]: [] }, misses: first.misses() });
		const secondResult = await second.pass;
		expect(second.catalogue.requests).toEqual([]);
		expect(secondResult.truncated).toBe(false);
	});

	// A create costs one catalogue look-up, so the same ceiling bounds them: what does not fit is owed.
	it('spends one look-up per create, and defers the ones past the ceiling', async () => {
		const ids = Array.from(
			{ length: CATALOGUE_LOOKUPS_MAX + 1 },
			(_, index) => `tt${50_000_000 + index}`
		);
		const { pass, catalogue } = run({
			entries: ids.map((imdbId) => movieEntry({ imdbId })),
			movies: ids
		});

		const result = await pass;

		// One look-up each, up to the ceiling: the last title is deferred rather than looked up.
		expect(catalogue.requests).toHaveLength(CATALOGUE_LOOKUPS_MAX);
		expect(result.counts.created).toBe(CATALOGUE_LOOKUPS_MAX);
		// More is owed, so the room follows the pass on instead of waiting for the daily floor.
		expect(result.truncated).toBe(true);
	});
});

// A title the catalogue will never carry used to be looked up on every pass, so ten of them spent
// the whole look-up ceiling and every create behind them waited for ever. A 404 is an answered
// answered question, so it is remembered — and an outage, which answered nothing, is not.
describe('a title the catalogue does not carry', () => {
	it('remembers the answer instead of asking again on the next pass', async () => {
		const first = run({ entries: [movieEntry()] });
		const firstResult = await first.pass;

		expect(first.catalogue.requests).toEqual([`${CATALOGUE}/meta/movie/${MOVIE}.json`]);
		expect(firstResult.counts).toEqual({ applied: 0, created: 0, conflicted: 0, skipped: 1 });
		const recorded = first.misses();
		expect(Object.keys(recorded)).toEqual([MOVIE]);
		expect(Number.isFinite(Date.parse(recorded[MOVIE]!.at))).toBe(true);

		const second = run({ entries: [movieEntry()], misses: recorded });
		const secondResult = await second.pass;

		// No request at all: the answer stands until the TTL runs out.
		expect(second.catalogue.requests).toEqual([]);
		expect(secondResult.counts).toEqual({ applied: 0, created: 0, conflicted: 0, skipped: 1 });
		// Nothing is owed by a title that costs nothing, so the room is not asked to follow on.
		expect(secondResult.truncated).toBe(false);
	});

	// A memory with an expiry, not a tombstone: Cinemeta does add titles, so a stale miss is retried
	// and a title it now carries heals.
	it('retries a miss older than the TTL, and clears it when the catalogue has the title', async () => {
		const stale = new Date(Date.now() - MISS_TTL_MS - 1).toISOString();
		const { pass, catalogue, misses } = run({
			entries: [movieEntry()],
			movies: [MOVIE],
			misses: { [MOVIE]: { at: stale } }
		});

		const result = await pass;

		expect(catalogue.requests).toHaveLength(1);
		expect(result.counts.created).toBe(1);
		expect(misses()).toEqual({});
	});

	it('re-stamps a stale miss the catalogue still does not carry', async () => {
		const stale = new Date(Date.now() - MISS_TTL_MS - 1).toISOString();
		const { pass, catalogue, misses } = run({
			entries: [movieEntry()],
			misses: { [MOVIE]: { at: stale } }
		});

		await pass;

		expect(catalogue.requests).toHaveLength(1);
		expect(Date.parse(misses()[MOVIE]!.at)).toBeGreaterThan(Date.parse(stale));
	});

	// An outage belongs to the catalogue, not to the title: recording it would leave a title it does
	// carry unaskable for a week.
	it('never records an error as a miss, and asks again on the next pass', async () => {
		const first = run({ entries: [movieEntry()], errors: [MOVIE] });

		await expect(first.pass).rejects.toThrow('Cinemeta answered 500');
		expect(first.misses()).toEqual({});

		const second = run({ entries: [movieEntry()], movies: [MOVIE], misses: first.misses() });

		expect((await second.pass).counts.created).toBe(1);
	});
});

describe('the catalogue ordering', () => {
	it('reads a series ordering once, then from its own storage', async () => {
		const first = run({
			items: [seriesItem(SERIES, [KEYS[0]])],
			entries: [entry()],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		await first.pass;

		expect(first.catalogue.requests).toEqual([`${CATALOGUE}/meta/series/${SERIES}.json`]);
		expect(first.orderings.get(SERIES)).toEqual(KEYS);

		// The second pass is given what the first stored, so Cinemeta is not asked again.
		const second = run({
			items: [seriesItem(SERIES, [KEYS[0]])],
			entries: [entry()],
			known: { [SERIES]: KEYS }
		});

		await second.pass;
		expect(second.catalogue.requests).toEqual([]);
	});

	// A conflict, never a guess: without the ordering the bitfield can be neither read nor written.
	it('conflicts when the catalogue has no ordering for a series', async () => {
		const { pass, account } = run({
			items: [seriesItem(SERIES, [KEYS[0]])],
			series: {},
			entries: [entry()]
		});

		const result = await pass;

		expect(result.counts).toEqual({ applied: 0, created: 0, conflicted: 1, skipped: 0 });
		expect(account.requests.some(({ url }) => url.endsWith('/datastorePut'))).toBe(false);
		// Nothing is agreed on a title whose watched set could not be read.
		expect(result.snapshot).toEqual({});
	});

	// A field over a longer catalogue is the show having gained episodes: the cached ordering is
	// dropped, so the next pass picks up the new one instead of conflicting for ever.
	it('drops an ordering that no longer fits the field Stremio holds', async () => {
		const fourth = `${SERIES}:1:4`;
		const grown = watchedBitfield([...KEYS, fourth]).encode([fourth]);
		const { pass, orderings } = run({
			items: [{ ...seriesItem(SERIES), state: { ...seriesItem(SERIES).state, watched: grown } }],
			known: { [SERIES]: KEYS },
			entries: [entry()]
		});

		const result = await pass;

		expect(result.counts.conflicted).toBe(1);
		expect(orderings.has(SERIES)).toBe(false);
		expect(result.truncated).toBe(true);
	});

	// One fetched in the pass that is conflicting already is current: asking Cinemeta again answers
	// the same and only spends the pass's subrequests.
	it('keeps an ordering it has just looked up, even while that title conflicts', async () => {
		const fourth = `${SERIES}:1:4`;
		const { pass, orderings } = run({
			// Stremio's field names a universe of four; Cinemeta's current list has three.
			items: [seriesItem(SERIES, [fourth], [fourth, ...KEYS])],
			series: { [SERIES]: KEYS },
			entries: [entry()]
		});

		const result = await pass;

		expect(result.counts.conflicted).toBe(1);
		expect(orderings.get(SERIES)).toEqual(KEYS);
		expect(result.truncated).toBe(false);
	});

	it('reuses prefetched datastoreMeta and index without calling datastoreMeta again', async () => {
		const items = [seriesItem(SERIES, [KEYS[0]])];
		const account = stremioAccountApi({ authKey: AUTH_KEY, items });
		const catalogue = cinemetaApi({ series: { [SERIES]: KEYS } });
		const marquee = marqueeApi({ entries: [entry()] });
		const index = indexOf(items);
		const meta: [string, number][] = [[SERIES, Date.parse(items[0]!._mtime ?? '') || 0]];

		const result = await reconcilePass({
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } },
			orderings: memoryOrderings({ [SERIES]: KEYS }).store,
			misses: memoryMisses().store,
			stremioIndex: memoryIndex(index).store,
			stremio: { stremioApi: API, authKey: AUTH_KEY, fetchImpl: account.fetch },
			cinemeta: { cinemetaApi: CATALOGUE, fetchImpl: catalogue.fetch },
			marquee: { fetcher: marquee.fetcher, token: 'mqr_test' },
			prefetched: { meta, index }
		});

		expect(result.counts.applied).toBe(0);
		expect(account.requests.filter(({ url }) => url.endsWith('/datastoreMeta'))).toHaveLength(0);
		expect(reads(account)).toEqual([]);
	});
});

describe('the per-pass caps', () => {
	it('looks up series only, once each', () => {
		const items = [seriesItem(SERIES), seriesItem(SERIES), seriesItem(OTHER_SERIES), libraryItem()];

		expect(seriesIds(items)).toEqual([SERIES, OTHER_SERIES]);
	});

	it.each([
		[0, []],
		[1, [SERIES]],
		[2, [SERIES, OTHER_SERIES]]
	])('with a cap of %i looks up %s', (max, expected) => {
		const items = [seriesItem(SERIES), seriesItem(OTHER_SERIES)];

		expect(orderingsToFetch(items, new Map(), max)).toEqual(expected);
	});

	it('never asks again for an ordering it already has', () => {
		const items = [seriesItem(SERIES), seriesItem(OTHER_SERIES)];

		expect(orderingsToFetch(items, new Map([[SERIES, KEYS]]))).toEqual([OTHER_SERIES]);
	});

	// Cinemeta does not carry every show, and a library with enough of those would spend the whole
	// ceiling on the same ids every pass and never look up a series added later.
	it('looks a series up once even when the catalogue has no ordering for it', async () => {
		const first = run({ items: [seriesItem(SERIES, [KEYS[0]])], series: {}, entries: [entry()] });
		const firstResult = await first.pass;

		expect(first.catalogue.requests).toHaveLength(1);
		expect(firstResult.counts.conflicted).toBe(1);

		const second = run({
			items: [seriesItem(SERIES, [KEYS[0]])],
			series: {},
			entries: [entry()],
			known: Object.fromEntries(first.orderings)
		});
		const secondResult = await second.pass;

		expect(second.catalogue.requests).toEqual([]);
		expect(secondResult.counts.conflicted).toBe(1);
	});

	// Beyond the cap, deferred titles wait silently for the next warm-up pass instead of spamming
	// `no-video-keys` conflicts. The orderings fetched are kept, so the next pass picks up where it stopped.
	it('stops at the cap, and picks up where it stopped on the next pass without conflict spam', async () => {
		const series = Array.from({ length: CATALOGUE_LOOKUPS_MAX + 2 }, (_, index) => {
			const id = `tt${10_000_000 + index}`;
			return { id, keys: [`${id}:1:1`] };
		});
		const catalogue = Object.fromEntries(series.map(({ id, keys }) => [id, keys]));
		const items = series.map(({ id, keys }) => seriesItem(id, keys, keys));

		const first = run({ items, series: catalogue });
		const firstResult = await first.pass;

		expect(first.catalogue.requests).toHaveLength(CATALOGUE_LOOKUPS_MAX);
		expect(firstResult.counts.conflicted).toBe(0);
		expect(firstResult.conflicts).toEqual([]);
		expect(firstResult.activity.filter((a) => a.detail === 'no-video-keys')).toEqual([]);
		expect(firstResult.truncated).toBe(true);

		const second = run({ items, series: catalogue, known: Object.fromEntries(first.orderings) });
		const secondResult = await second.pass;

		expect(second.catalogue.requests).toHaveLength(2);
		expect(secondResult.counts.conflicted).toBe(0);
		expect(secondResult.truncated).toBe(false);
	});

	it('reverts snapshot and flags follow-up when applyCommands reports upstream_unavailable', async () => {
		const account = stremioAccountApi({
			authKey: AUTH_KEY,
			items: [libraryItem({ _id: MOVIE, state: { watched: [MOVIE] } })]
		});
		const fetcher = {
			fetch: async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
				if ((init?.method ?? 'GET') === 'GET')
					return Response.json({ entries: [], nextCursor: null });
				return Response.json({
					applied: 0,
					unchanged: 0,
					failed: [{ id: MOVIE, code: 'upstream_unavailable', reason: 'TMDB down' }]
				});
			}
		} as unknown as Fetcher;

		const result = await reconcilePass({
			snapshot: {},
			orderings: memoryOrderings().store,
			misses: memoryMisses().store,
			stremioIndex: memoryIndex().store,
			stremio: { stremioApi: API, authKey: AUTH_KEY, fetchImpl: account.fetch },
			cinemeta: { cinemetaApi: CATALOGUE },
			marquee: { fetcher, token: 'mqr_test' }
		});

		expect(result.snapshot?.[MOVIE]).toBeUndefined();
		expect(result.counts.conflicted).toBe(1);
		expect(result.truncated).toBe(true);
		expect(result.conflicts).toEqual([{ id: MOVIE, reason: 'upstream_unavailable' }]);
		expect(result.activity).toEqual([
			expect.objectContaining({
				direction: 'out',
				action: 'conflict',
				externalId: MOVIE,
				detail: 'upstream_unavailable'
			})
		]);
	});

	it('populates outbound activity for creates and puts while excluding dry runs', async () => {
		const live = await run({
			entries: [movieEntry()],
			movies: [MOVIE],
			names: { [MOVIE]: 'The Matrix' }
		}).pass;

		expect(live.conflicts).toEqual([]);
		expect(live.activity).toEqual([
			expect.objectContaining({
				direction: 'out',
				action: 'created',
				externalId: MOVIE,
				title: 'The Matrix'
			})
		]);

		const dry = await run({
			entries: [movieEntry()],
			movies: [MOVIE],
			names: { [MOVIE]: 'The Matrix' },
			dryRun: true
		}).pass;
		expect(dry.activity).toEqual([]);
		expect(dry.writtenMeta).toEqual([]);
	});
});

/** One put and one command in the same plan: a series Marquee is behind on, a movie only Stremio has. */
const bothWrites: PassOptions = {
	items: [seriesItem(SERIES, [KEYS[0]]), libraryItem({ _id: MOVIE, state: { watched: [MOVIE] } })],
	entries: [entry({ episodes: [{ season: 1, episode: 3, watched: true }] })],
	snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
};

describe('a dry run', () => {
	it('plans the writes and issues neither of them', async () => {
		const { pass, account, marquee } = run({ ...bothWrites, dryRun: true });

		const result = await pass;

		expect(account.requests.some(({ url }) => url.endsWith('/datastorePut'))).toBe(false);
		expect(marquee.requests.some(({ method }) => method === 'POST')).toBe(false);
		expect(result.plan?.puts.map(({ id }) => id)).toEqual([SERIES]);
		expect(result.plan?.commands).toEqual([
			{ type: 'movie', id: MOVIE, removed: false, status: 'completed' }
		]);
	});

	// The counts are what the same input applies, so the two runs are comparable by eye.
	it('counts what it would have applied', async () => {
		const applied = await run(bothWrites).pass;
		const planned = await run({ ...bothWrites, dryRun: true }).pass;

		expect(planned.counts).toEqual(applied.counts);
		expect(planned.counts.applied).toBe(2);
	});

	// A snapshot of writes that never went out would make the next real pass believe they had.
	it('records no agreement, and no ordering it looked up', async () => {
		const { pass, orderings } = run({ ...bothWrites, dryRun: true });

		const result = await pass;

		expect(result.snapshot).toBeNull();
		expect(result.plan).not.toBeNull();
		expect(orderings.size).toBe(0);
	});

	// What a dry run shows for a title Stremio has never had: a create, named from the catalogue, and
	// no write — the plan is what the next armed pass would apply.
	it('reports the creates it would make, and makes none', async () => {
		const { pass, account, catalogue } = run({
			entries: [movieEntry()],
			movies: [MOVIE],
			names: { [MOVIE]: 'The Matrix' },
			dryRun: true
		});

		const result = await pass;

		expect(result.plan?.creates).toEqual([{ id: MOVIE, name: 'The Matrix', type: 'movie' }]);
		expect(result.counts).toEqual({ applied: 1, created: 1, conflicted: 0, skipped: 0 });
		expect(written(account)).toEqual([]);
		// Read, not written: the look-up is spent, the ordering it found is not stored.
		expect(catalogue.requests).toEqual([`${CATALOGUE}/meta/movie/${MOVIE}.json`]);
	});

	it('samples the plan rather than carrying the whole library', async () => {
		const items = Array.from({ length: 7 }, (_, index) =>
			libraryItem({ _id: `tt${20_000_000 + index}`, state: { watched: [] } })
		);
		const { pass } = run({ items, dryRun: true });

		const result = await pass;

		expect(result.counts.applied).toBe(7);
		expect(result.plan?.commands).toHaveLength(5);
	});

	// The count that needs explaining is `conflicted`, and a reason is the whole explanation.
	it('samples the conflicts with the reason each was left undecided', async () => {
		const { pass } = run({ items: [seriesItem(SERIES, [], KEYS)], series: {}, dryRun: true });

		const result = await pass;

		expect(result.counts.conflicted).toBe(1);
		expect(result.plan?.conflicts).toEqual([{ id: SERIES, reason: 'no-video-keys' }]);
	});

	it('caps the conflicts it samples', async () => {
		const count = CONFLICT_SAMPLE_MAX + 3;
		const items = Array.from({ length: count }, (_, index) => {
			const id = `tt${30_000_000 + index}`;
			return seriesItem(id, [], [`${id}:1:1`]);
		});
		// Known-empty orderings (already looked up, not deferred by the per-pass lookup cap) all
		// genuinely conflict in a single pass.
		const known = Object.fromEntries(items.map((item) => [item._id, [] as string[]]));
		const { pass } = run({ items, series: {}, known, dryRun: true });

		const result = await pass;

		expect(result.counts.conflicted).toBe(count);
		expect(result.plan?.conflicts).toHaveLength(CONFLICT_SAMPLE_MAX);
	});

	// Unset and `'0'` are both "apply": only `'1'` arms the switch, and that comparison is the room's.
	it.each([[undefined], [false]])('applies when the flag is %o', async (dryRun) => {
		const { pass, account } = run({ ...bothWrites, dryRun });

		const result = await pass;

		expect(result.plan).toBeNull();
		expect(result.snapshot).not.toBeNull();
		expect(account.requests.some(({ url }) => url.endsWith('/datastorePut'))).toBe(true);
	});
});

describe('failures', () => {
	it('throws a rejected token upward, for the room to record', async () => {
		const { pass } = run({ marqueeStatus: 401 });

		await expect(pass).rejects.toMatchObject({ name: 'MarqueeError', status: 401 });
	});

	// Stremio answers application errors with 200, so the envelope is what carries the failure —
	// and a half-read library must fail the pass, not reconcile against it.
	it('throws a Stremio refusal instead of merging what it did manage to read', async () => {
		const { fetcher } = marqueeApi();
		const pass = reconcilePass({
			snapshot: {},
			orderings: memoryOrderings().store,
			misses: memoryMisses().store,
			stremioIndex: memoryIndex().store,
			stremio: {
				stremioApi: API,
				authKey: 'somebody-elses-key',
				fetchImpl: stremioAccountApi().fetch
			},
			cinemeta: { cinemetaApi: CATALOGUE },
			marquee: { fetcher, token: 'mqr_test' }
		});

		await expect(pass).rejects.toMatchObject({ name: 'StremioError', code: 5992 });
	});
});
