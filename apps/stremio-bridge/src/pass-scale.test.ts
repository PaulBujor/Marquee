/**
 * A pass over a library the size a real account has, rather than the two or three titles the rest of
 * the suite carries: whether the caps hold, what one pass costs in subrequests, and whether work
 * bigger than one pass drains or plans the same first titles for ever.
 *
 * Every scenario drives `reconcilePass` over the doubles in `testing/`, so the subrequest count is
 * the pass's own: each double records what it answered.
 */
import { describe, expect, it } from 'vitest';
import type { CatalogueMisses } from './cinemeta';
import { COMMAND_BATCH_MAX, type LibraryEntry, PAGES_MAX, readSyncState } from './marquee';
import {
	CATALOGUE_LOOKUPS_MAX,
	type MissStore,
	type OrderingStore,
	WRITES_MAX,
	reconcilePass
} from './pass';
import { CREATES_MAX, type Snapshot, type SnapshotItem } from './reconcile';
import { type StremioIndex, stremioSide } from './stremio-index';
import { cinemetaApi } from './testing/cinemeta';
import { fakeFetcher } from './testing/fetcher';
import {
	type LibraryItem,
	libraryItem,
	stremioAccountApi,
	watchedBitfield
} from './testing/stremio';

const API = 'https://api.strem.io/api';
const CATALOGUE = 'https://v3-cinemeta.strem.io';
const AUTH_KEY = 'marquee-test-auth-key';

/** The Free plan's subrequests per invocation: what every cap below is a term in. */
const SUBREQUESTS_MAX = 50;

/** The endpoint's own page size. The client never names one, so this is what a page costs. */
const RECEIVER_PAGE_SIZE = 100;

/** IMDb ids the merge accepts (`tt` + digits), spaced so a generated one cannot collide by accident. */
const imdbIdOf = (n: number): string => `tt${1_000_000 + n}`;
const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index);

const movieEntry = (
	id: string,
	status: 'want_to_watch' | 'completed' = 'want_to_watch'
): LibraryEntry => ({
	imdbId: id,
	tracking: { mediaId: `media-${id}`, status, removed: false },
	media: { id: `media-${id}`, type: 'movie' },
	episodes: null
});

const showEntry = (id: string): LibraryEntry => ({
	imdbId: id,
	tracking: { mediaId: `media-${id}`, status: 'watching', removed: false },
	media: { id: `media-${id}`, type: 'show' },
	episodes: [{ season: 1, episode: 1, watched: true }]
});

/** An unwatched movie, as both sides hold one that has never been played. */
const movieItem = (id: string): LibraryItem => libraryItem({ _id: id, state: { watched: [] } });

/** A series holding the one watched episode `showEntry` names, indexed by its own ordering. */
function showItem(id: string): LibraryItem {
	const keys = [`${id}:1:1`];
	const base = libraryItem({ _id: id, name: 'A series', type: 'series' });

	return {
		...base,
		state: { ...base.state, video_id: keys[0], watched: watchedBitfield(keys).encode(keys) }
	};
}

/** Both sides settled on this title: on the list, nothing watched. */
const settled = (ids: string[]): Snapshot =>
	Object.fromEntries(
		ids.map((id): [string, SnapshotItem] => [id, { removed: false, watched: [] }])
	);

/** The snapshot of a settled series: on the list, its one episode watched. */
const seriesAgreed = (ids: string[]): Snapshot =>
	Object.fromEntries(
		ids.map((id): [string, SnapshotItem] => [id, { removed: false, watched: [`${id}:1:1`] }])
	);

interface HandleOptions {
	items?: LibraryItem[];
	series?: Record<string, string[]>;
	movies?: string[];
	snapshot?: Snapshot;
	/** The map the last pass recorded; absent is a handle that has never recorded one. */
	index?: StremioIndex;
	/** The misses the last pass recorded; absent is a handle that has never recorded one. */
	misses?: CatalogueMisses;
}

/**
 * One handle over in-memory Stremio, Cinemeta and Marquee, whose snapshot, change map and orderings
 * carry from pass to pass as a room's storage does. Marquee answers in pages of `RECEIVER_PAGE_SIZE`
 * and a command batch answers `applied` per title, which is how the receiver counts it.
 */
function handle(options: HandleOptions = {}) {
	const account = stremioAccountApi({ authKey: AUTH_KEY, items: options.items ?? [] });
	const catalogue = cinemetaApi({ series: options.series, movies: options.movies });

	let snapshot: Snapshot = options.snapshot ?? {};
	let index: StremioIndex | null = options.index ?? null;
	let misses: CatalogueMisses = options.misses ?? {};
	const orderings = new Map<string, string[]>();

	const missStore: MissStore = {
		read: async () => misses,
		write: async (next) => {
			misses = next;
		}
	};

	const orderingStore: OrderingStore = {
		read: async (ids) =>
			new Map(
				ids.filter((id) => orderings.has(id)).map((id) => [id, orderings.get(id) as string[]])
			),
		write: async (written) => {
			for (const [id, keys] of written) orderings.set(id, keys);
		},
		drop: async (ids) => {
			for (const id of ids) orderings.delete(id);
		}
	};

	/**
	 * One alarm's work — the probe, then the pass — answering with what was done and every call it
	 * made by purpose, because the budget is one invocation's and the probe is counted in it.
	 */
	async function run(entries: LibraryEntry[]) {
		account.requests.length = 0;
		catalogue.requests.length = 0;

		const marquee = fakeFetcher();
		marquee.answers((url, init) => {
			if (url.pathname.endsWith('/sync-state')) return Response.json({ sequence: 1 });

			if (init?.method === 'POST') {
				const { items } = JSON.parse(String(init.body)) as { items: unknown[] };
				// A command per title, for a title Marquee has no row for: one event each.
				return Response.json({ applied: items.length, unchanged: 0, failed: [] });
			}

			const page = Number(url.searchParams.get('cursor') ?? 0);
			const from = page * RECEIVER_PAGE_SIZE;
			const next = from + RECEIVER_PAGE_SIZE < entries.length ? String(page + 1) : null;

			return Response.json({
				entries: entries.slice(from, from + RECEIVER_PAGE_SIZE),
				nextCursor: next
			});
		});

		await readSyncState({ fetcher: marquee.fetcher, token: 'mqr_test' });

		const result = await reconcilePass({
			snapshot,
			orderings: orderingStore,
			misses: missStore,
			stremioIndex: {
				read: async () => index,
				write: async (next) => {
					index = next;
				}
			},
			stremio: { stremioApi: API, authKey: AUTH_KEY, fetchImpl: account.fetch },
			cinemeta: { cinemetaApi: CATALOGUE, fetchImpl: catalogue.fetch },
			marquee: { fetcher: marquee.fetcher, token: 'mqr_test' }
		});
		if (result.snapshot) snapshot = result.snapshot;

		const probes = marquee.calls.filter(({ url }) => url.endsWith('/sync-state'));
		const pages = marquee.calls.filter(
			({ url, init }) => !url.endsWith('/sync-state') && (init?.method ?? 'GET') === 'GET'
		);
		const batches = marquee.calls.filter(({ init }) => init?.method === 'POST');
		const puts = account.requests.filter(({ url }) => url.endsWith('/datastorePut'));
		const reads = account.requests.filter(({ url }) => !url.endsWith('/datastorePut'));
		const calls = {
			probes: probes.length,
			pages: pages.length,
			batches: batches.length,
			reads: reads.length,
			putChunks: puts.length,
			lookups: catalogue.requests.length
		};

		return {
			result,
			counts: result.counts,
			/** Every subrequest the invocation made, by what it was for: the budget is the sum of these. */
			calls: { ...calls, total: Object.values(calls).reduce((sum, n) => sum + n, 0) },
			/** What its library read asked for: `{ all: true }`, or the ids. */
			readsOf: reads
				.filter(({ url }) => url.endsWith('/datastoreGet'))
				.map(({ body }) => (body.all === true ? { all: true } : { ids: body.ids })),
			/** The ids it wrote to Stremio, puts and creates alike. */
			written: puts.flatMap(({ body }) =>
				(body.changes as { _id: string }[]).map(({ _id }) => _id)
			),
			/** The ids it told Marquee about, in the order the batches carried them. */
			commands: batches.flatMap(({ init }) =>
				(JSON.parse(String(init?.body)).items as { id: string }[]).map(({ id }) => id)
			)
		};
	}

	return { run, index: (): StremioIndex | null => index, misses: (): CatalogueMisses => misses };
}

describe('the subrequest budget', () => {
	// The documented worst case, every cap at its ceiling in one pass: the page ceiling, the look-up
	// ceiling, and every write `WRITES_MAX` allows. A command batch and a put draw on the same budget,
	// so the two tops are separate scenarios — 750 writes is 15 put chunks or 2 command batches.
	it('fits one pass of every cap at its ceiling inside 50 subrequests', async () => {
		const owed = WRITES_MAX + 10;
		const putIds = range(owed).map((n) => imdbIdOf(n));
		const seriesIds = range(CATALOGUE_LOOKUPS_MAX).map((n) => imdbIdOf(owed + n));
		// The rest of a full page ceiling's worth of titles, already in agreement.
		const fillerIds = range(PAGES_MAX * RECEIVER_PAGE_SIZE - putIds.length - seriesIds.length).map(
			(n) => imdbIdOf(owed + seriesIds.length + n)
		);

		const handle_ = handle({
			items: [...fillerIds.map(movieItem), ...putIds.map(movieItem), ...seriesIds.map(showItem)],
			series: Object.fromEntries(seriesIds.map((id) => [id, [`${id}:1:1`]])),
			snapshot: { ...settled([...fillerIds, ...putIds]), ...seriesAgreed(seriesIds) }
		});

		const pass = await handle_.run([
			...fillerIds.map((id) => movieEntry(id)),
			...putIds.map((id) => movieEntry(id, 'completed')),
			...seriesIds.map(showEntry)
		]);

		// Every write the budget allows (13 put chunks leaving 1 subrequest for reporting + 3 KV headroom).
		expect(pass.counts).toEqual({ applied: 650, created: 0, conflicted: 0, skipped: 0 });
		expect(pass.result.truncated).toBe(true);

		// The measured sum, term by term: 1 + 20 + 2 + 10 + 13 = 46 (leaving 1 for report + 3 for KV headroom = 50).
		expect(pass.calls).toEqual({
			probes: 1,
			pages: PAGES_MAX,
			reads: 2,
			lookups: CATALOGUE_LOOKUPS_MAX,
			putChunks: 13,
			batches: 0,
			total: 46
		});
		expect(pass.calls.total + 1 + 3).toBeLessThanOrEqual(SUBREQUESTS_MAX);
	});

	// The other top: a plan of nothing but commands, which is what a library Stremio has and Marquee
	// has never been told about produces.
	it('spends command batches inside the subrequest budget', async () => {
		const handle_ = handle({ items: range(WRITES_MAX).map((n) => movieItem(imdbIdOf(n))) });

		const pass = await handle_.run([]);

		expect(pass.counts.applied).toBe(WRITES_MAX);
		expect(pass.calls).toEqual({
			probes: 1,
			pages: 1,
			reads: 2,
			lookups: 0,
			putChunks: 0,
			batches: Math.ceil(WRITES_MAX / COMMAND_BATCH_MAX),
			total: 4 + Math.ceil(WRITES_MAX / COMMAND_BATCH_MAX)
		});
		expect(pass.calls.total + 3).toBeLessThanOrEqual(SUBREQUESTS_MAX);
	});

	it('respects the 50-subrequest limit on mixed puts and multi-episode commands', async () => {
		const putIds = range(500).map((n) => imdbIdOf(n)); // 10 put chunks
		const cmdCount = 100; // 100 * 20? 5 batches at 20 each, or throttled by pages
		const cmdIds = range(cmdCount).map((n) => imdbIdOf(500 + n));
		// 20 pages + 2 reads + 1 probe + 3 KV = 26 spent → 24 write subrequests left (10 put chunks + 14 cmd batches = 280 cmds)
		const fillerIds = range(PAGES_MAX * RECEIVER_PAGE_SIZE - putIds.length).map((n) =>
			imdbIdOf(1000 + n)
		);
		const handle_ = handle({
			items: [
				...fillerIds.map(movieItem),
				...putIds.map(movieItem),
				...cmdIds.map((id) => libraryItem({ _id: id, state: { watched: [id] } }))
			],
			snapshot: settled([...fillerIds, ...putIds])
		});

		const pass = await handle_.run([
			...fillerIds.map((id) => movieEntry(id)),
			...putIds.map((id) => movieEntry(id, 'completed'))
		]);

		expect(pass.calls.total + 3).toBeLessThanOrEqual(SUBREQUESTS_MAX);
		expect(pass.written).toEqual(putIds);
		expect(pass.commands).toEqual(cmdIds);
	});
});

describe('a create backlog larger than one pass', () => {
	// A pass can never plan `CREATES_MAX` creates: each costs a catalogue look-up, and the look-up
	// ceiling is the smaller of the two.
	it('is bounded by the look-up ceiling, not the create cap', () => {
		expect(CREATES_MAX).toBeGreaterThan(CATALOGUE_LOOKUPS_MAX);
	});

	// The failure this cannot repeat: planning the same first titles every pass, because nothing
	// records which ones were left over. A created title leaves the candidate set, so the next pass
	// starts where this one stopped.
	it('plans the next titles each pass, and creates each exactly once', async () => {
		const count = CATALOGUE_LOOKUPS_MAX * 3 + 2;
		const ids = range(count).map((n) => imdbIdOf(n));
		const handle_ = handle({ movies: ids });
		const entries = ids.map((id) => movieEntry(id));

		const created: string[] = [];
		const perPass: number[] = [];
		for (let pass = 0; pass < 4; pass += 1) {
			const outcome = await handle_.run(entries);
			created.push(...outcome.written);
			perPass.push(outcome.counts.created);
			// Three passes' worth is owed after each of the first three.
			expect(outcome.result.truncated).toBe(pass < 3);
		}

		expect(perPass).toEqual([
			CATALOGUE_LOOKUPS_MAX,
			CATALOGUE_LOOKUPS_MAX,
			CATALOGUE_LOOKUPS_MAX,
			2
		]);
		// In library order, and never twice: the same first ten for ever would read as duplicates.
		expect(created).toEqual(ids);
	});

	// Ten titles Cinemeta does not carry ahead of a create backlog used to spend the whole
	// look-up ceiling every pass, so nothing behind them was ever planned and `truncated` stayed true
	// — which re-armed the room every 30 seconds instead of the probe interval. A remembered miss
	// costs no request, so the second pass reaches the creates.
	it('drains a create backlog behind a ceiling of titles the catalogue does not carry', async () => {
		const missing = range(CATALOGUE_LOOKUPS_MAX).map((n) => imdbIdOf(n));
		const carried = range(CATALOGUE_LOOKUPS_MAX + 5).map((n) =>
			imdbIdOf(CATALOGUE_LOOKUPS_MAX + n)
		);
		const handle_ = handle({ movies: carried });
		const entries = [...missing, ...carried].map((id) => movieEntry(id));

		const first = await handle_.run(entries);

		// The first pass can only answer for the unaskable titles: the ceiling is what they cost.
		expect(first.calls.lookups).toBe(CATALOGUE_LOOKUPS_MAX);
		expect(first.counts).toEqual({
			applied: 0,
			created: 0,
			conflicted: 0,
			skipped: CATALOGUE_LOOKUPS_MAX
		});
		expect(first.result.truncated).toBe(true);
		expect(Object.keys(handle_.misses())).toHaveLength(CATALOGUE_LOOKUPS_MAX);

		// The second asks the catalogue nothing about them and spends every look-up on a create.
		const second = await handle_.run(entries);

		expect(second.calls.lookups).toBe(CATALOGUE_LOOKUPS_MAX);
		expect(second.counts).toEqual({
			applied: CATALOGUE_LOOKUPS_MAX,
			created: CATALOGUE_LOOKUPS_MAX,
			conflicted: 0,
			skipped: CATALOGUE_LOOKUPS_MAX
		});

		// The rest is owed, and the pass after it is complete: nothing is left, so the room goes back
		// to the probe interval rather than following itself on.
		const third = await handle_.run(entries);

		expect(third.counts).toEqual({ applied: 5, created: 5, conflicted: 0, skipped: 10 });
		expect(third.result.truncated).toBe(false);
	});

	it('does not spin or starve creates when cached misses exceed CREATES_MAX', async () => {
		const missingCount = CREATES_MAX + 5;
		const missing = range(missingCount).map((n) => imdbIdOf(n));
		const realId = imdbIdOf(missingCount);
		const now = new Date().toISOString();
		const handle_ = handle({
			movies: [realId],
			misses: Object.fromEntries(missing.map((id) => [id, { at: now }]))
		});
		const entries = [...missing, realId].map((id) => movieEntry(id));

		const pass = await handle_.run(entries);

		expect(pass.written).toEqual([realId]);
		expect(pass.counts).toEqual({
			applied: 1,
			created: 1,
			conflicted: 0,
			skipped: missingCount
		});
		expect(pass.result.truncated).toBe(false);
		expect(Object.keys(handle_.misses())).toHaveLength(missingCount);
	});
});

describe('a change index with hundreds of entries', () => {
	// The delta's whole point at real size: an index of 500 costs one read of the three that moved,
	// not 500. Past `CHANGED_IDS_MAX` the read falls back to the whole library — `pass.test.ts`.
	it('reads only the ids that moved, out of 500', async () => {
		const ids = range(500).map((n) => imdbIdOf(n));
		const items = ids.map(movieItem);
		const recorded = stremioSide(
			null,
			items.map((item): [string, number] => [item._id, Date.parse(item._mtime ?? '')]),
			items
		).index;
		const moved = items.map((item, index) =>
			index < 3 ? { ...item, _mtime: '2024-02-01T00:00:00.000Z' } : item
		);

		const handle_ = handle({ items: moved, index: recorded, snapshot: settled(ids) });
		const pass = await handle_.run(ids.map((id) => movieEntry(id)));

		expect(pass.readsOf).toEqual([{ ids: ids.slice(0, 3) }]);
		expect(pass.calls.reads).toBe(2);
		// Every entry kept, so the next pass still has all 500 to compare against.
		expect(Object.keys(handle_.index() ?? {})).toHaveLength(ids.length);
		expect(pass.counts.applied).toBe(0);
	});
});

describe('what a pass counts as applied', () => {
	const A = 'tt0133093';
	const B = 'tt0068646';
	const C = 'tt0111161';

	// One new title in Marquee, on an account whose Stremio library already held two titles Marquee
	// had never agreed on. The pass adds the new one *and* writes those two back into Marquee, and
	// `applied` is the sum of all three: it counts titles written in either direction, not writes for
	// the title that prompted the pass.
	it('counts a create and the account it backfills in one number', async () => {
		const handle_ = handle({
			items: [libraryItem({ _id: A, state: { watched: [A] } }), movieItem(B)],
			movies: [A, B, C]
		});

		const pass = await handle_.run([movieEntry(C)]);

		expect(pass.counts).toEqual({ applied: 3, created: 1, conflicted: 0, skipped: 0 });
		// One Stremio write, the create, and one command naming the two titles Marquee lacked.
		expect(pass.written).toEqual([C]);
		expect(pass.commands).toEqual([A, B]);

		// Once that backfill has been applied there is nothing left to write: the three is a first
		// pass over a paired account, not the same write repeating.
		const second = await handle_.run([movieEntry(A, 'completed'), movieEntry(B), movieEntry(C)]);
		expect(second.counts).toEqual({ applied: 0, created: 0, conflicted: 0, skipped: 0 });
	});

	// No title is written twice in one pass, whichever of the three sources writes it: a put of a
	// title Marquee moved, a create of one Stremio never had, and a command for one Marquee lacks.
	it('writes a title once', async () => {
		const series = 'tt0944947';
		const echoed = 'tt0903747';
		const created = 'tt0111162';
		const keys = [`${series}:1:1`];
		const base = libraryItem({ _id: series, name: 'A series', type: 'series' });

		const handle_ = handle({
			items: [
				// Never played, so an empty field — the ordering below is what would give one meaning.
				{ ...base, state: { ...base.state, video_id: keys[0], watched: '' } },
				movieItem(echoed)
			],
			series: { [series]: keys },
			// Nothing agreed for the series, so its watched episode is the change the put carries.
			snapshot: { [series]: { removed: false, watched: [] } },
			movies: [created]
		});

		const pass = await handle_.run([showEntry(series), movieEntry(created)]);

		expect(pass.written).toEqual([series, created]);
		expect(pass.commands).toEqual([echoed]);
		expect(new Set(pass.written).size).toBe(pass.written.length);
	});

	// The other shape a single write has on the pass after another: a title Stremio holds as `temp`
	// — played, never added — converges in two passes. The first tells Marquee; the promotion that
	// puts the item in the library is the next pass's one write.
	it('promotes a temp item on the pass after it tells Marquee', async () => {
		const handle_ = handle({
			items: [{ ...movieItem(A), temp: true, removed: true }],
			movies: [A]
		});

		const first = await handle_.run([movieEntry(A)]);
		const second = await handle_.run([movieEntry(A)]);

		expect(first.written).toEqual([]);
		expect(first.commands).toEqual([A]);
		expect(second.written).toEqual([A]);
		expect((await handle_.run([movieEntry(A)])).counts.applied).toBe(0);
	});
});
