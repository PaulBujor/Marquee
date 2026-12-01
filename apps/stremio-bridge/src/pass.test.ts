import { describe, expect, it } from 'vitest';
import type { LibraryEntry } from './marquee';
import {
	CATALOGUE_LOOKUPS_MAX,
	CONFLICT_SAMPLE_MAX,
	type OrderingStore,
	orderingsToFetch,
	reconcilePass,
	seriesIds
} from './pass';
import type { Snapshot } from './reconcile';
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

interface PassOptions {
	items?: LibraryItem[];
	entries?: LibraryEntry[];
	snapshot?: Snapshot;
	series?: Record<string, string[]>;
	known?: Record<string, string[]>;
	marqueeStatus?: number;
	dryRun?: boolean;
}

/** One pass over in-memory Stremio, Cinemeta and Marquee. */
function run(options: PassOptions = {}) {
	const account = stremioAccountApi({ authKey: AUTH_KEY, items: options.items ?? [] });
	const catalogue = cinemetaApi({
		series: options.series ?? { [SERIES]: KEYS, [OTHER_SERIES]: OTHER_KEYS }
	});
	const marquee = marqueeApi({ entries: options.entries ?? [], status: options.marqueeStatus });
	const { store, orderings } = memoryOrderings(options.known);

	const pass = reconcilePass({
		snapshot: options.snapshot ?? {},
		orderings: store,
		stremio: { stremioApi: API, authKey: AUTH_KEY, fetchImpl: account.fetch },
		cinemeta: { cinemetaApi: CATALOGUE, fetchImpl: catalogue.fetch },
		marquee: { fetcher: marquee.fetcher, token: 'mqr_test' },
		dryRun: options.dryRun
	});

	return { pass, account, catalogue, marquee, orderings };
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
		expect(result.counts).toEqual({ applied: 1, conflicted: 0, skipped: 0 });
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
		expect(result.counts).toEqual({ applied: 1, conflicted: 0, skipped: 0 });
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

		expect((await pass).counts).toEqual({ applied: 0, conflicted: 0, skipped: 2 });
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

		expect(result.counts).toEqual({ applied: 0, conflicted: 1, skipped: 0 });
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

	// Beyond the cap a title conflicts and is written to neither side. The orderings fetched are
	// kept, so the next pass takes the next batch instead of starting the same list again.
	it('stops at the cap, and picks up where it stopped on the next pass', async () => {
		const series = Array.from({ length: CATALOGUE_LOOKUPS_MAX + 2 }, (_, index) => {
			const id = `tt${10_000_000 + index}`;
			return { id, keys: [`${id}:1:1`] };
		});
		const catalogue = Object.fromEntries(series.map(({ id, keys }) => [id, keys]));
		const items = series.map(({ id, keys }) => seriesItem(id, keys, keys));

		const first = run({ items, series: catalogue });
		const firstResult = await first.pass;

		expect(first.catalogue.requests).toHaveLength(CATALOGUE_LOOKUPS_MAX);
		expect(firstResult.counts.conflicted).toBe(2);

		const second = run({ items, series: catalogue, known: Object.fromEntries(first.orderings) });
		const secondResult = await second.pass;

		expect(second.catalogue.requests).toHaveLength(2);
		expect(secondResult.counts.conflicted).toBe(0);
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
		const { pass } = run({ items, series: {}, dryRun: true });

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
