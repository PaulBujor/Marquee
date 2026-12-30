import { describe, expect, it } from 'vitest';
import {
	agrees,
	CREATES_MAX,
	planReconcile,
	type MarqueeTitle,
	type ReconcileInput,
	type StremioItem
} from './reconcile';
import {
	libraryItem,
	watchedBitfield,
	type LibraryItem,
	type LibraryItemState
} from './testing/stremio';

const SERIES = 'tt0944947';
const KEYS = [`${SERIES}:1:1`, `${SERIES}:1:2`, `${SERIES}:1:3`];
const bitfield = watchedBitfield(KEYS);

/** A series exactly as Stremio stores one: the bitfield indexed by the catalogue order above. */
function seriesItem(
	options: {
		watched?: string[];
		item?: Partial<LibraryItem>;
		state?: Partial<LibraryItemState>;
	} = {}
): LibraryItem {
	const { watched = [], item = {}, state = {} } = options;
	const base = libraryItem({ _id: SERIES, name: 'Breaking Bad', type: 'series' });

	return {
		...base,
		...item,
		state: {
			...base.state,
			...state,
			watched: bitfield.encode(watched),
			video_id: watched[0] ?? KEYS[0]
		}
	};
}

/** Marquee's side of one title, already restated in Stremio's vocabulary. */
const title = (overrides: Partial<MarqueeTitle> = {}): MarqueeTitle => ({
	id: SERIES,
	type: 'show',
	removed: false,
	watched: [],
	...overrides
});

const plan = (input: Partial<ReconcileInput> = {}) =>
	planReconcile({
		entries: [],
		items: [],
		snapshot: {},
		videoKeys: { [SERIES]: KEYS },
		...input
	});

/** A put is typed with the fields the merge reads; the runtime value is the whole item it read. */
const asItem = (put: StremioItem): LibraryItem => put as LibraryItem;

describe('agreement', () => {
	it('writes nothing when both sides already match', () => {
		const item = seriesItem({ watched: [KEYS[0]] });
		const agreed = { removed: false, watched: [KEYS[0]] };

		const result = plan({
			items: [item],
			entries: [title({ watched: [KEYS[0]] })],
			snapshot: { [SERIES]: agreed }
		});

		expect(result.puts).toEqual([]);
		expect(result.commands).toEqual([]);
		expect(result.conflicts).toEqual([]);
		expect(result.snapshot[SERIES]).toEqual(agreed);
	});
});

describe('Marquee moved, Stremio still equals the snapshot', () => {
	it('echoes the full item for a tombstone, keeping every field it did not change', () => {
		const item = seriesItem({
			watched: [KEYS[1], KEYS[2]],
			item: { behaviorHints: { hasScheduledVideos: true, defaultVideoId: KEYS[0] } },
			state: { timeOffset: 12_345, duration: 3_600_000 }
		});

		const result = plan({
			items: [item],
			entries: [title({ removed: true, watched: [KEYS[1], KEYS[2]] })],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[1], KEYS[2]] } }
		});

		expect(result.puts).toHaveLength(1);
		const put = asItem(result.puts[0]);
		expect(put.removed).toBe(true);
		expect(put.temp).toBe(false);
		// `datastorePut` replaces: everything the merge did not decide has to still be in the write.
		expect(put).toMatchObject({
			_id: SERIES,
			name: 'Breaking Bad',
			type: 'series',
			poster: item.poster,
			posterShape: item.posterShape,
			_ctime: item._ctime,
			behaviorHints: item.behaviorHints
		});
		expect(put.state).toMatchObject({ timeOffset: 12_345, duration: 3_600_000 });

		expect(result.snapshot[SERIES]).toEqual({ removed: true, watched: [KEYS[1], KEYS[2]] });
	});

	it('unions the watched set into the bitfield, through the real codec', () => {
		const item = seriesItem({ watched: [KEYS[0]] });

		const result = plan({
			items: [item],
			entries: [title({ watched: [KEYS[0], KEYS[2]] })],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		expect(bitfield.decode(result.puts[0]?.state?.watched ?? '')).toEqual([KEYS[0], KEYS[2]]);
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [KEYS[0], KEYS[2]] });
	});

	it('never deletes a watched bit: an un-watch in Marquee is a loss, not a write', () => {
		const result = plan({
			items: [seriesItem({ watched: KEYS })],
			entries: [title({ watched: [KEYS[0]] })],
			snapshot: { [SERIES]: { removed: false, watched: KEYS } }
		});

		expect(result.puts).toEqual([]);
		expect(result.commands).toEqual([]);
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: KEYS });
	});

	it('never turns a removal into an unwatch of everything on the title', () => {
		const result = plan({
			items: [seriesItem({ watched: KEYS })],
			entries: [title({ removed: true, watched: [] })],
			snapshot: { [SERIES]: { removed: false, watched: KEYS } }
		});

		const put = asItem(result.puts[0]);
		expect(put.removed).toBe(true);
		// The bitfield is how progress survives a removal, so the tombstone must carry it untouched.
		expect(bitfield.decode(put.state.watched)).toEqual(KEYS);
		expect(result.commands).toEqual([]);
	});

	it('keeps the item on Stremio when Marquee re-adds a title Stremio tombstoned', () => {
		const item = seriesItem({ watched: [KEYS[0]], item: { removed: true } });

		const result = plan({
			items: [item],
			entries: [title({ removed: false, watched: [KEYS[0]] })],
			snapshot: { [SERIES]: { removed: true, watched: [KEYS[0]] } }
		});

		expect(result.puts[0]).toMatchObject({ removed: false, temp: false });
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [KEYS[0]] });
	});
});

describe('Stremio moved', () => {
	it('reports a conflict and writes nothing in either direction', () => {
		const result = plan({
			items: [seriesItem({ watched: [KEYS[0]], item: { removed: true } })],
			entries: [title({ watched: [KEYS[0]] })],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		expect(result.conflicts).toEqual([{ id: SERIES, reason: 'stremio-changed' }]);
		expect(result.puts).toEqual([]);
		expect(result.commands).toEqual([]);
		// The snapshot does not move: the next run has to see the same divergence.
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [KEYS[0]] });
	});

	// A pass that put Stremio's field but died before recording the agreement re-enters here. When
	// Marquee knows an episode the catalogue ordering lacks, the merged set can never equal what
	// Stremio now holds, so the agreement fast path never matches and the title stays conflicted —
	// no writes, and no Marquee change for it either. Pinned, not fixed: a resolution needs the
	// applied marker, so the pass writes the snapshot before it can be lost this way instead.
	it('stays conflicted when a landed put left the snapshot behind and an episode is unfamiliar', () => {
		const unfamiliar = `${SERIES}:1:9`;

		const result = plan({
			items: [seriesItem({ watched: [KEYS[0]] })],
			entries: [title({ watched: [KEYS[0], unfamiliar] })],
			snapshot: { [SERIES]: { removed: false, watched: [] } }
		});

		expect(result.conflicts).toEqual([{ id: SERIES, reason: 'stremio-changed' }]);
		expect(result.puts).toEqual([]);
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [] });
	});

	it('resolves a Stremio-only additive watch instead of deadlocking when Marquee still matches agreed', () => {
		const result = plan({
			items: [seriesItem({ watched: [KEYS[0], KEYS[1]] })],
			entries: [title({ watched: [KEYS[0]] })],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		expect(result.conflicts).toEqual([]);
		expect(result.commands).toEqual([
			{
				type: 'show',
				id: SERIES,
				removed: false,
				episodes: [
					{ season: 1, episode: 1, watched: true },
					{ season: 1, episode: 2, watched: true }
				]
			}
		]);
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [KEYS[0], KEYS[1]] });
	});

	it('treats duplicate keys in a watched array as unequal in agrees()', () => {
		expect(
			agrees({ removed: false, watched: ['k1', 'k2'] }, { removed: false, watched: ['k1', 'k1'] })
		).toBe(false);
	});
});

describe('adopting Stremio', () => {
	it('folds "played but never added" into tracked, with its watch state', () => {
		const result = plan({
			items: [seriesItem({ watched: [KEYS[0]], item: { temp: true, removed: true } })]
		});

		expect(result.puts).toEqual([]);
		expect(result.commands).toEqual([
			{
				type: 'show',
				id: SERIES,
				removed: false,
				episodes: [{ season: 1, episode: 1, watched: true }]
			}
		]);
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [KEYS[0]] });
	});

	it('never pushes a removal into Marquee, which would take the progress with it', () => {
		const result = plan({
			items: [seriesItem({ watched: [KEYS[0]], item: { temp: false, removed: true } })],
			entries: [title({ watched: [KEYS[0]] })]
		});

		expect(result.commands).toEqual([]);
		expect(result.puts).toEqual([]);
		expect(result.snapshot[SERIES]).toEqual({ removed: true, watched: [KEYS[0]] });
	});

	it('reads a watched movie as a completed status', () => {
		const watched = libraryItem({ state: { watched: ['tt0133093'] } });

		const result = plan({ items: [watched], videoKeys: {} });

		expect(result.commands).toEqual([
			{ type: 'movie', id: 'tt0133093', removed: false, status: 'completed' }
		]);
	});

	it('lists an unwatched movie it has never seen without inventing a status', () => {
		const result = plan({ items: [libraryItem()], videoKeys: {} });

		expect(result.commands).toEqual([{ type: 'movie', id: 'tt0133093', removed: false }]);
	});

	it('reads a movie watched via timesWatched even when state.watched is empty or absent', () => {
		const base = libraryItem({ _id: 'tt0133093' });
		const emptyWatched = {
			...base,
			state: { ...base.state, timesWatched: 1, flaggedWatched: 0, watched: '' }
		};
		const missingWatched = {
			...base,
			state: {
				video_id: 'tt0133093',
				timesWatched: 1,
				flaggedWatched: 0
			} as unknown as LibraryItemState
		};

		for (const item of [emptyWatched, missingWatched]) {
			const result = plan({ items: [item], videoKeys: {} });
			expect(result.conflicts).toEqual([]);
			expect(result.commands).toEqual([
				{ type: 'movie', id: 'tt0133093', removed: false, status: 'completed' }
			]);
		}
	});

	it('reads a movie watched via flaggedWatched when timesWatched is 0', () => {
		const base = libraryItem({ _id: 'tt0133093' });
		const flagged = {
			...base,
			state: { ...base.state, timesWatched: 0, flaggedWatched: 1, watched: '' }
		};

		const result = plan({ items: [flagged], videoKeys: {} });

		expect(result.conflicts).toEqual([]);
		expect(result.commands).toEqual([
			{ type: 'movie', id: 'tt0133093', removed: false, status: 'completed' }
		]);
	});

	it('pushes timesWatched and flaggedWatched when marking a movie completed from Marquee', () => {
		const unwatched = libraryItem({ _id: 'tt0133093', state: { timeOffset: 12_000 } });
		const result = plan({
			items: [unwatched],
			entries: [title({ id: 'tt0133093', type: 'movie', watched: ['tt0133093'] })],
			snapshot: { tt0133093: { removed: false, watched: [] } },
			videoKeys: {},
			nowIso: '2026-12-25T18:00:00.000Z'
		});

		expect(result.puts).toHaveLength(1);
		expect(result.puts[0]?.state).toMatchObject({
			watched: '',
			timesWatched: 1,
			flaggedWatched: 1,
			lastWatched: '2026-12-25T18:00:00.000Z',
			timeOffset: 0
		});
		expect(result.snapshot.tt0133093).toEqual({ removed: false, watched: ['tt0133093'] });
	});

	it('preserves timesWatched greater than 1 on movie puts', () => {
		const rewatched = libraryItem({
			_id: 'tt0133093',
			removed: true,
			state: { timesWatched: 3, flaggedWatched: 1, lastWatched: '2025-01-01T00:00:00.000Z' }
		});
		const result = plan({
			items: [rewatched],
			entries: [title({ id: 'tt0133093', type: 'movie', removed: false, watched: ['tt0133093'] })],
			snapshot: { tt0133093: { removed: true, watched: ['tt0133093'] } },
			videoKeys: {}
		});

		expect(result.puts).toHaveLength(1);
		expect(result.puts[0]?.state).toMatchObject({
			watched: '',
			timesWatched: 3,
			flaggedWatched: 1,
			lastWatched: '2025-01-01T00:00:00.000Z',
			timeOffset: 0
		});
	});

	it('upgrades a legacy 1-bit movie watched field without conflicting on stremio-changed', () => {
		const base = libraryItem({ _id: 'tt0133093' });
		const legacy = {
			...base,
			state: {
				...base.state,
				timesWatched: 0,
				flaggedWatched: 0,
				watched: watchedBitfield(['tt0133093']).encode(['tt0133093'])
			}
		};

		const result = plan({
			items: [legacy],
			entries: [title({ id: 'tt0133093', type: 'movie', watched: ['tt0133093'] })],
			snapshot: { tt0133093: { removed: false, watched: ['tt0133093'] } },
			videoKeys: {},
			nowIso: '2026-12-25T18:00:00.000Z'
		});

		expect(result.conflicts).toEqual([]);
		expect(result.puts).toHaveLength(1);
		expect(result.puts[0]?.state).toMatchObject({
			watched: '',
			timesWatched: 1,
			flaggedWatched: 1,
			lastWatched: '2026-12-25T18:00:00.000Z',
			timeOffset: 0
		});
		expect(result.snapshot.tt0133093).toEqual({ removed: false, watched: ['tt0133093'] });
	});
});

describe('a title only Marquee has', () => {
	// Two-way means the title appears in Stremio. The merge emits the intent and nothing else: the item
	// it becomes needs the catalogue's name and poster, which is not this module's to read.
	it('plans a create, with the watched set Marquee holds', () => {
		const result = plan({ entries: [title({ watched: [KEYS[0]] })] });

		expect(result.creates).toEqual([title({ watched: [KEYS[0]] })]);
		expect(result.puts).toEqual([]);
		expect(result.conflicts).toEqual([]);
	});

	// A tombstone is not a title to add: Marquee took it off the list, so both sides already agree.
	it('never creates a tombstoned title, and records nothing to agree on', () => {
		const result = plan({
			entries: [title({ removed: true, watched: [KEYS[0]] })],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		expect(result.creates).toEqual([]);
		expect(result.conflicts).toEqual([]);
		expect(result.snapshot).toEqual({});
	});

	// A create is a write, and the ceiling is the pass's subrequest budget: what it leaves over is
	// planned again next pass, and counted rather than silently dropped.
	it('caps the creates it plans, and counts the ones it left out', () => {
		const overflow = 3;
		const entries = Array.from({ length: CREATES_MAX + overflow }, (_, index) =>
			title({ id: `tt${40_000_000 + index}` })
		);

		const result = plan({ entries });

		expect(result.creates).toHaveLength(CREATES_MAX);
		expect(result.createsCapped).toBe(overflow);
		expect(result.truncated).toBe(true);
		expect(result.snapshot).toEqual({});
	});

	it("counts a create against the plan's writes", () => {
		const result = plan({ entries: [title()], maxWrites: 0 });

		expect(result.creates).toEqual([]);
		expect(result.truncated).toBe(true);
	});

	it('refuses a projection entry that is not an IMDb id', () => {
		const result = plan({ entries: [title({ id: 'tmdb:1396' })] });

		expect(result.conflicts).toEqual([{ id: 'tmdb:1396', reason: 'invalid-entry' }]);
		// No id Stremio could address, so there is nothing to add either.
		expect(result.creates).toEqual([]);
	});
});

describe('what it refuses to decide', () => {
	it('refuses a projection that contradicts the item it names', () => {
		const result = plan({ items: [seriesItem()], entries: [title({ type: 'movie' })] });

		expect(result.conflicts).toEqual([{ id: SERIES, reason: 'type-mismatch' }]);
	});

	it('skips a series whose catalogue ordering is unknown', () => {
		const result = planReconcile({
			items: [seriesItem({ watched: [KEYS[0]] })],
			entries: [],
			snapshot: {},
			videoKeys: {}
		});

		expect(result.conflicts).toEqual([{ id: SERIES, reason: 'no-video-keys' }]);
		expect(result.puts).toEqual([]);
		expect(result.commands).toEqual([]);
		expect(result.snapshot).toEqual({});
	});

	it('skips a bitfield it cannot read against the ordering it has', () => {
		const base = seriesItem();
		// First one ends at a video this catalogue does not know; the second is not a bitfield at all.
		const elsewhere = watchedBitfield([`${SERIES}:9:9`]).encode([`${SERIES}:9:9`]);

		for (const watched of [elsewhere, 'garbage']) {
			const result = plan({ items: [{ ...base, state: { ...base.state, watched } }] });

			expect(result.conflicts).toEqual([{ id: SERIES, reason: 'unreadable-watched' }]);
		}
	});

	it('skips a series deferred by the lookup cap without reporting a conflict', () => {
		const result = planReconcile({
			items: [seriesItem({ watched: [KEYS[0]] })],
			entries: [],
			snapshot: {},
			videoKeys: {},
			deferredOrderingIds: new Set([SERIES])
		});

		expect(result.conflicts).toEqual([]);
		expect(result.puts).toEqual([]);
		expect(result.commands).toEqual([]);
		expect(result.snapshot).toEqual({});
	});

	it('decodes all-zero undefined-anchor bitfields as unwatched without staleOrderings', () => {
		const base = seriesItem();
		const emptyAnchor = 'undefined:1:eJxjAAAAAQAB';

		const result = plan({ items: [{ ...base, state: { ...base.state, watched: emptyAnchor } }] });

		expect(result.conflicts).toEqual([]);
		expect(result.staleOrderings).toEqual([]);
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [] });
	});

	it('aligns watched bits when the catalogue gained Season 0 videos at the front', () => {
		const before = seriesItem({ watched: [KEYS[0], KEYS[2]] });
		const prepended = [`${SERIES}:0:1`, ...KEYS];

		const result = planReconcile({
			items: [before],
			entries: [title({ watched: [KEYS[0], KEYS[2]] })],
			snapshot: {},
			videoKeys: { [SERIES]: prepended }
		});

		expect(result.conflicts).toEqual([]);
		expect(result.staleOrderings).toEqual([]);
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [KEYS[0], KEYS[2]] });
	});

	it('conflicts rather than throwing on an item with no state to read', () => {
		const base = seriesItem();

		for (const item of [
			{ ...base, state: undefined },
			{ ...base, state: { watched: 42 as unknown as string } }
		]) {
			const result = plan({ items: [item] });

			expect(result.conflicts).toEqual([{ id: SERIES, reason: 'unreadable-watched' }]);
		}
	});

	// The stored field names its own universe size, so a shorter catalogue would drop bits while
	// still reporting a set — that is a conflict, not a resize.
	it('skips a non-zero field written over a longer universe than the caller has', () => {
		const base = seriesItem();
		const longer = watchedBitfield(KEYS).encode([KEYS[0]]);

		const result = planReconcile({
			items: [{ ...base, state: { ...base.state, watched: longer } }],
			entries: [],
			snapshot: {},
			videoKeys: { [SERIES]: KEYS.slice(0, 2) }
		});

		expect(result.conflicts).toEqual([{ id: SERIES, reason: 'unreadable-watched' }]);
		// The one unreadable case a fresh look-up heals, so the pass drops the ordering and refetches.
		expect(result.staleOrderings).toEqual([SERIES]);
	});

	// A field that fits no ordering of its own universe is Stremio's to rewrite; asking Cinemeta
	// again answers exactly the same, and only spends the pass's subrequests.
	it('does not ask for a new ordering when the stored field itself is corrupt', () => {
		const base = seriesItem();
		const corrupt = `${KEYS[0]}:3:not-valid-base64!`;
		const result = plan({ items: [{ ...base, state: { ...base.state, watched: corrupt } }] });

		expect(result.conflicts).toEqual([{ id: SERIES, reason: 'unreadable-watched' }]);
		expect(result.staleOrderings).toEqual([]);
	});

	it('forgets a title both sides have dropped', () => {
		const result = plan({ snapshot: { [SERIES]: { removed: true, watched: [] } } });

		expect(result.snapshot).toEqual({});
		expect(result.conflicts).toEqual([]);
	});
});

describe('the per-pass write budget', () => {
	// A pass shares its invocation's subrequest ceiling, so a plan bigger than the budget is applied
	// over several passes. A title it did not write must not be recorded as agreed either — the next
	// pass would then see Stremio disagreeing with the snapshot and refuse it for ever.
	it('stops at the budget and leaves the rest to be planned again', () => {
		// Two movies: each is a command Marquee has not seen, and neither needs a catalogue ordering.
		const result = planReconcile({
			items: [
				libraryItem({ _id: 'tt0133093', state: { watched: ['tt0133093'] } }),
				libraryItem({ _id: 'tt0068646', state: { watched: ['tt0068646'] } })
			],
			entries: [],
			snapshot: {},
			videoKeys: {},
			maxWrites: 1
		});

		expect(result.commands).toHaveLength(1);
		expect(result.truncated).toBe(true);
		expect(Object.keys(result.snapshot)).toEqual([result.commands[0]?.id]);
	});

	it('is not truncated when everything fits', () => {
		const result = plan({ items: [seriesItem({ watched: [KEYS[0]] })], maxWrites: 1 });

		expect(result.truncated).toBe(false);
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [KEYS[0]] });
	});
});

describe('writing only what actually changed', () => {
	// Stremio writes one bitfield per episode count, so a stored field can cover fewer videos than the
	// catalogue and still name the same set. Re-encoding it would be a write for no reason.
	it('does not re-encode a shorter field that already means the same', () => {
		const base = seriesItem();
		const shorter = watchedBitfield([KEYS[0], KEYS[1]]).encode([KEYS[0]]);

		const result = plan({
			items: [{ ...base, state: { ...base.state, watched: shorter } }],
			// Marquee dropped the bit: an un-watch is not expressible, so there is nothing to write.
			entries: [title({ watched: [] })],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		expect(result.puts).toEqual([]);
		expect(result.snapshot[SERIES]).toEqual({ removed: false, watched: [KEYS[0]] });
	});

	// A `temp` item is outside the user's library: agreeing on the values is not enough when Marquee
	// tracks the title, or it would never enter that library.
	it('promotes a temp item that Marquee already tracks', () => {
		const item = seriesItem({ watched: [KEYS[0]], item: { temp: true, removed: true } });

		const result = plan({
			items: [item],
			entries: [title({ watched: [KEYS[0]] })],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		expect(result.puts).toHaveLength(1);
		expect(result.puts[0]).toMatchObject({ removed: false, temp: false });
		expect(bitfield.decode(result.puts[0]?.state?.watched ?? '')).toEqual([KEYS[0]]);
		expect(result.commands).toEqual([]);
	});

	it('skips freshMissIds before CREATES_MAX without truncating', () => {
		const misses = Array.from({ length: CREATES_MAX + 5 }, (_, i) => `tt${60_000_000 + i}`);
		const real = 'tt60999999';
		const result = plan({
			entries: [...misses, real].map((id) => title({ id, type: 'movie' })),
			freshMissIds: new Set(misses)
		});

		expect(result.skippedMisses).toBe(misses.length);
		expect(result.creates.map((c) => c.id)).toEqual([real]);
		expect(result.truncated).toBe(false);
	});

	it('flags follow-up when initial listing leaves Marquee disagreements or temp items', () => {
		const result = plan({
			items: [seriesItem({ watched: [KEYS[0]], item: { temp: true, removed: true } })],
			entries: [title({ watched: [KEYS[0], KEYS[1]] })]
		});

		expect(result.commands).toHaveLength(1);
		expect(result.truncated).toBe(true);
	});

	it('advances _mtime strictly past a future or same-second item _mtime', () => {
		const nowIso = '2026-12-30T10:00:00.200Z';
		const future = libraryItem({
			_id: 'tt1160419',
			temp: true,
			_mtime: '2027-01-15T12:00:00.400Z',
			state: { watched: ['tt1160419'] }
		});
		const sameSecond = libraryItem({
			_id: 'tt0133093',
			temp: true,
			_mtime: '2026-12-30T10:00:00.900Z',
			state: { watched: ['tt0133093'] }
		});

		const result = plan({
			items: [future, sameSecond],
			entries: [
				title({ id: 'tt1160419', type: 'movie', watched: ['tt1160419'] }),
				title({ id: 'tt0133093', type: 'movie', watched: ['tt0133093'] })
			],
			snapshot: {
				tt1160419: { removed: false, watched: ['tt1160419'] },
				tt0133093: { removed: false, watched: ['tt0133093'] }
			},
			videoKeys: {},
			nowIso
		});

		expect(result.puts).toHaveLength(2);
		expect(result.puts.find((item) => item._id === 'tt1160419')?._mtime).toBe(
			'2027-01-15T12:00:01.000Z'
		);
		expect(result.puts.find((item) => item._id === 'tt0133093')?._mtime).toBe(
			'2026-12-30T10:00:01.000Z'
		);
	});

	it('uses title.lastWatchedAt when item lastWatched is absent or empty and preserves existing', () => {
		const watchedAt = '2026-07-25T10:59:03.811Z';
		const existingWatchedAt = '2025-02-01T00:00:00.000Z';
		const missing = libraryItem({
			_id: 'tt1160419',
			temp: true,
			state: { watched: ['tt1160419'], lastWatched: '' }
		});
		const populated = libraryItem({
			_id: 'tt0133093',
			temp: true,
			state: { watched: ['tt0133093'], lastWatched: existingWatchedAt }
		});

		const result = plan({
			items: [missing, populated],
			entries: [
				title({
					id: 'tt1160419',
					type: 'movie',
					watched: ['tt1160419'],
					lastWatchedAt: watchedAt
				}),
				title({
					id: 'tt0133093',
					type: 'movie',
					watched: ['tt0133093'],
					lastWatchedAt: watchedAt
				})
			],
			snapshot: {
				tt1160419: { removed: false, watched: ['tt1160419'] },
				tt0133093: { removed: false, watched: ['tt0133093'] }
			},
			videoKeys: {},
			nowIso: '2026-12-30T10:00:00.000Z'
		});

		expect(result.puts.find((item) => item._id === 'tt1160419')?.state?.lastWatched).toBe(
			watchedAt
		);
		expect(result.puts.find((item) => item._id === 'tt0133093')?.state?.lastWatched).toBe(
			existingWatchedAt
		);
	});

	it('fills all six required numeric LibraryItemState fields on puts', () => {
		const sparse = {
			...seriesItem({ watched: [KEYS[0]] }),
			state: { video_id: KEYS[0], watched: bitfield.encode([KEYS[0]]) }
		};

		const result = plan({
			items: [sparse],
			entries: [title({ watched: [KEYS[0], KEYS[1]], lastWatchedAt: '2026-08-05T21:30:00.000Z' })],
			snapshot: { [SERIES]: { removed: false, watched: [KEYS[0]] } }
		});

		expect(result.puts).toHaveLength(1);
		expect(result.puts[0]?.state).toMatchObject({
			timeWatched: 0,
			timeOffset: 0,
			overallTimeWatched: 0,
			timesWatched: 0,
			flaggedWatched: 0,
			duration: 0,
			lastWatched: '2026-08-05T21:30:00.000Z'
		});
	});
});
