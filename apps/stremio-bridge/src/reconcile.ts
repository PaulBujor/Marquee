/**
 * The merge: per title, what Stremio says now, what Marquee says now, and what both sides last
 * agreed on — turned into a plan of writes for each direction.
 *
 * Pure by construction: it reads no binding, calls nothing, and knows Marquee's state only as
 * `MarqueeTitle`, restated in Stremio's vocabulary. The one wire it does know is Stremio's, because
 * a `datastorePut` **replaces** the record it writes: a plan carrying only the changed fields would
 * delete every field it left out, so a put is always the item as it was read.
 */
import { isImdbId, type MediaType } from './addon';
import { coordinateOf } from './intent';
import type { LibraryCommand } from './marquee';
import { decode, encode, headerOf } from './watched-field';

/**
 * Marquee's state for one title, in Stremio's vocabulary — a projection, never the API's wire shape.
 *
 * `adapt.ts` produces these from the library read. A title with no IMDb alias is unrepresentable in
 * Stremio, so that adapter skips and counts it: inventing an id would address a different title, and
 * no id at all is not an address.
 */
export interface MarqueeTitle {
	/** The IMDb id both sides know the title by; anything else cannot be addressed in Stremio. */
	id: string;
	type: MediaType;
	/** Marquee's tombstone: the title is off the list, but its row and history remain. */
	removed: boolean;
	/**
	 * Watched videos in Stremio's key vocabulary — the title id itself for a movie, `${id}:${season}:${episode}`
	 * for an episode — never Marquee's own season/episode pairs. Composing those keys is the
	 * adapter's job: it has the numbers, while a bitfield has only positions.
	 */
	watched: string[];
	/** ISO-8601 UTC timestamp of when the title was added in Marquee. */
	addedAt?: string;
	/** ISO-8601 UTC timestamp of when the movie was completed or the latest episode was watched. */
	lastWatchedAt?: string;
}

/** What both sides last agreed on for one title, in the same vocabulary. */
export interface SnapshotItem {
	removed: boolean;
	watched: string[];
	/** ISO-8601 UTC timestamp of when the title was added in Marquee. */
	addedAt?: string;
	/** ISO-8601 UTC timestamp of when the movie was completed or the latest episode was watched. */
	lastWatchedAt?: string;
}

/** Per title, by IMDb id. An id with no entry has never been agreed on. */
export type Snapshot = Record<string, SnapshotItem>;

/**
 * The fields of a Stremio library item this module reads. A put is the whole item, so the fields it
 * does not name ride along untouched.
 */
export interface StremioItem {
	_id: string;
	type: 'movie' | 'series' | 'channel' | 'tv' | (string & {});
	temp: boolean;
	removed: boolean;
	_mtime?: string;
	/** Read, never rebuilt. Absent on a body that is not the shape this type hopes for. */
	state?: {
		watched?: string;
		video_id?: string;
		timeWatched?: number;
		timeOffset?: number;
		overallTimeWatched?: number;
		timesWatched?: number;
		flaggedWatched?: number;
		duration?: number;
		lastWatched?: string;
	};
}

export interface ReconcileInput {
	/** Marquee's side, already projected. */
	entries: MarqueeTitle[];
	/** Stremio's whole library, as `datastoreGet` returns it. */
	items: StremioItem[];
	snapshot: Snapshot;
	/** Catalogue ordering per series id (`tt…` → `['tt…:1:1', …]`): the bitfield is positional. */
	videoKeys: Record<string, string[]>;
	/**
	 * Titles recently confirmed absent from the catalogue: skipped before `CREATES_MAX` so known
	 * unaskable titles never consume create slots or trigger truncated spin loops.
	 */
	freshMissIds?: ReadonlySet<string>;
	/**
	 * Series whose catalogue ordering was deferred to a later pass by the lookup ceiling: skipped
	 * silently instead of being reported as `no-video-keys` conflicts during warm-up.
	 */
	deferredOrderingIds?: ReadonlySet<string>;
	/** Timestamp stamped on `_mtime` for outgoing puts, kept pure for tests. */
	nowIso?: string;
	/**
	 * The most writes one plan may carry, because a pass shares its invocation's subrequest ceiling.
	 * Whatever is left over is planned again next pass — omitted, nothing is capped.
	 */
	maxWrites?: number;
}

export type ConflictReason =
	/** A projection entry that is not addressable in Stremio, or that contradicts the item. */
	| 'invalid-entry'
	| 'type-mismatch'
	/** A series whose catalogue ordering is unknown: its watched set cannot be read or written. */
	| 'no-video-keys'
	/** A serialized bitfield that cannot be read against the ordering we have. */
	| 'unreadable-watched'
	/** Stremio moved away from the snapshot; that change belongs to the inbound queue. */
	| 'stremio-changed';

/** Something the merge deliberately did not decide, reported rather than guessed at. */
export interface Conflict {
	id: string;
	reason: ConflictReason;
}

export interface ReconcilePlan {
	/** Full items for `datastorePut`, changed ones only. */
	puts: StremioItem[];
	/**
	 * Titles Marquee tracks that Stremio has never had: an item to add, not one to echo. The intent
	 * only — building the item needs the catalogue's name and poster, which is not this module's.
	 */
	creates: MarqueeTitle[];
	/** Creates left out by `CREATES_MAX`, planned again next pass rather than lost. */
	createsCapped: number;
	commands: LibraryCommand[];
	/**
	 * The agreement to record. Persist it only once every put and command above has been applied —
	 * the plan is idempotent, so an unapplied plan is re-planned rather than lost.
	 */
	snapshot: Snapshot;
	conflicts: Conflict[];
	/**
	 * Orderings shorter than the field Stremio holds — the one unreadable case a fresh look-up can
	 * heal. Everything else that fails to read is the field's own problem, and refetching the
	 * catalogue only spends the pass's subrequests again for the same answer.
	 */
	staleOrderings: string[];
	/** Creates skipped because they are already in the fresh-miss cache. */
	skippedMisses: number;
	/** The plan hit `maxWrites` or `CREATES_MAX`: the titles it left alone are planned again next pass. */
	truncated: boolean;
}

/**
 * How many titles one plan may plan a create for. Each costs a catalogue look-up in `pass.ts`, which
 * is a subrequest of the same invocation, so the ceiling that binds is really that one; this keeps a
 * first pairing against a large list from planning a whole library's worth of items at once.
 */
export const CREATES_MAX = 25;

/** Stremio's `series` is Marquee's `show`; `channel` and `tv` are out of scope for the merge. */
const mediaType = (type: StremioItem['type']): MediaType | null => {
	if (type === 'movie') return 'movie';
	if (type === 'series') return 'show';
	return null;
};

/**
 * A write per side, decided by whose change the difference is. Nothing is written when the two sides
 * agree, and nothing is written to Stremio when Stremio is somewhere the snapshot does not recognise.
 */
export function planReconcile(input: ReconcileInput): ReconcilePlan {
	const titles = new Map(input.entries.map((entry) => [entry.id, entry]));
	const items = new Map(input.items.map((item) => [item._id, item]));
	const freshMissIds = input.freshMissIds ?? new Set<string>();
	const deferredOrderingIds = input.deferredOrderingIds ?? new Set<string>();
	const nowIso = input.nowIso ?? new Date().toISOString();
	const plan: ReconcilePlan = {
		puts: [],
		creates: [],
		createsCapped: 0,
		commands: [],
		snapshot: { ...input.snapshot },
		conflicts: [],
		staleOrderings: [],
		skippedMisses: 0,
		truncated: false
	};

	let writes = 0;
	/** False once the plan is full: the title is then left exactly as it was, for a later pass. */
	const budgeted = (): boolean => {
		if (input.maxWrites !== undefined && writes >= input.maxWrites) {
			plan.truncated = true;
			return false;
		}

		writes += 1;
		return true;
	};

	for (const id of new Set([...items.keys(), ...titles.keys(), ...Object.keys(input.snapshot)])) {
		const item = items.get(id) ?? null;
		const title = titles.get(id) ?? null;
		const agreed = input.snapshot[id] ?? null;
		const conflict = (reason: ConflictReason): void => {
			plan.conflicts.push({ id, reason });
		};

		// Gone from both sides: the snapshot is history nobody can act on any more.
		if (!item && !title) {
			delete plan.snapshot[id];
			continue;
		}

		// A channel or live-TV item is never imported and never mistaken for a deletion.
		if (item && !mediaType(item.type)) continue;
		// The projection is caller-supplied, so an id Stremio could not address is refused, not dropped.
		if (title && !isImdbId(title.id)) {
			conflict('invalid-entry');
			continue;
		}

		if (!item) {
			// A title Marquee tracks that Stremio has never had is the one gap a write can close, and it is
			// a create rather than a put: there is no item to echo, so `pass.ts` builds it from the
			// catalogue. A tombstone is never created — Marquee took it off the list, so both sides already
			// agree it is not in the library, and the snapshot has nothing left to record.
			if (!title || title.removed) {
				delete plan.snapshot[id];
				continue;
			}

			if (freshMissIds.has(id)) {
				plan.skippedMisses += 1;
				continue;
			}

			if (plan.creates.length >= CREATES_MAX) {
				plan.createsCapped += 1;
				plan.truncated = true;
				continue;
			}

			// Left unagreed, like a put: an agreement is recorded only once the item exists, which is what
			// `pass.ts` does after the write. A plan for a create that was never applied is then simply
			// planned again, instead of leaving a dangling agreement to confuse the next pass.
			if (budgeted()) plan.creates.push(title);
			continue;
		}

		const type = mediaType(item.type) as MediaType;
		if (title && title.type !== type) {
			conflict('type-mismatch');
			continue;
		}

		// A movie's watched state lives in `timesWatched`/`flaggedWatched`, not the episode bitfield.
		let keys: string[];
		let watched: string[];
		let legacyMovieUpgrade = false;
		if (type === 'movie') {
			keys = [item._id];
			watched = isMovieWatchedInStremio(item.state) ? [item._id] : [];
			legacyMovieUpgrade = watched.length === 0 && hasLegacyMovieBit(item._id, item.state);
		} else {
			if (deferredOrderingIds.has(item._id)) continue;
			const videoKeys = input.videoKeys[item._id];
			// Never a guess: without the ordering the bitfield was written against, a decode would answer
			// with the wrong set, and writing that back would drop watched bits Stremio holds.
			if (!videoKeys || videoKeys.length === 0) {
				conflict('no-video-keys');
				continue;
			}
			keys = videoKeys;

			const read = readWatched(item.state?.watched, keys);
			if (!('watched' in read)) {
				conflict('unreadable-watched');
				if (read.unreadable === 'stale-ordering') plan.staleOrderings.push(id);
				continue;
			}
			watched = read.watched;
		}

		// Stremio's four shapes in Marquee's two: `temp` is "played but never added", which Marquee
		// can only hold as tracked — there is no watched-but-unlisted there.
		const stremio: SnapshotItem = { removed: !item.temp && item.removed, watched };
		const marquee: SnapshotItem | null = title && {
			removed: title.removed,
			watched: title.watched
		};

		// Agreement is not just the same values: a `temp` item is not in the user's library, so a title
		// Marquee tracks has to be promoted into one — otherwise it stays outside that library for ever.
		if (marquee && !item.temp && agrees(stremio, marquee)) {
			plan.snapshot[id] = stremio;
			continue;
		}

		if (agreed && !agrees(stremio, agreed)) {
			// A movie previously written with only the 1-bit `state.watched` field upgrades seamlessly to
			// `timesWatched`/`flaggedWatched` instead of deadlocking on `stremio-changed`.
			const canUpgradeLegacyMovie =
				type === 'movie' &&
				legacyMovieUpgrade &&
				marquee !== null &&
				agrees(marquee, agreed) &&
				agreed.watched.includes(item._id) &&
				!stremio.removed;
			if (!canUpgradeLegacyMovie) {
				// If only Stremio moved additively while Marquee still matches the last agreement (e.g. a
				// missed addon webhook or a watch from another client), push the non-destructive Stremio
				// addition to Marquee instead of deadlocking. Destructive moves (removals, unwatched bits)
				// or concurrent edits on both sides still conflict for explicit resolution.
				const watchedSet = new Set(watched);
				if (
					marquee &&
					agrees(marquee, agreed) &&
					!stremio.removed &&
					agreed.watched.every((key) => watchedSet.has(key))
				) {
					if (!budgeted()) continue;
					plan.commands.push(listing(item, type, watched));
					plan.snapshot[id] = stremio;
					continue;
				}

				conflict('stremio-changed');
				continue;
			}
		}

		if (agreed && marquee) {
			// Stremio is exactly where we left it, so the difference is Marquee's to push. The union
			// decides the watched set: a bit either side knows is a watch that happened.
			const union = new Set([...watched, ...marquee.watched]);
			const merged = keys.filter((key) => union.has(key));
			const target: SnapshotItem = { removed: marquee.removed, watched: merged };

			// What matters is what the stored field means, not the string it is stored as: Stremio writes
			// one per episode count, so a shorter universe holding the same set re-encodes to a longer
			// string, and that is not a change. A `temp` item is always written, to promote it.
			// A difference no field can express — an un-watched bit — is a loss by design, not a write.
			if (!item.temp && agrees(stremio, target)) {
				plan.snapshot[id] = target;
				continue;
			}

			// Left unagreed rather than recorded as applied: this pass did not write it, so the next one
			// plans it again from the same agreement.
			if (!budgeted()) continue;

			const baseState = {
				timeWatched: 0,
				timeOffset: 0,
				overallTimeWatched: 0,
				timesWatched: 0,
				flaggedWatched: 0,
				duration: 0,
				...item.state
			};

			const nextState =
				type === 'movie'
					? merged.length > 0
						? {
								...baseState,
								watched: '',
								timesWatched: Math.max(1, item.state?.timesWatched ?? 0),
								flaggedWatched: Math.max(1, item.state?.flaggedWatched ?? 0),
								lastWatched: item.state?.lastWatched || title?.lastWatchedAt || nowIso,
								timeOffset: 0
							}
						: {
								...baseState,
								watched: ''
							}
					: {
							...baseState,
							watched: encode(keys, merged),
							...(merged.length > 0 && !item.state?.lastWatched && title?.lastWatchedAt
								? { lastWatched: title.lastWatchedAt }
								: {})
						};

			plan.snapshot[id] = target;
			plan.puts.push({
				...item,
				_mtime: nextMtime(item._mtime, nowIso),
				removed: target.removed,
				temp: false,
				state: nextState
			});
			continue;
		}

		// Nothing agreed yet, or Marquee has no row: Stremio is the only state there is, so Marquee is
		// told to match it. A removal is never pushed that way — it would take the episode progress
		// with it, and every real removal already arrived through the inbound queue.
		if (!stremio.removed) {
			if (!budgeted()) continue;
			plan.commands.push(listing(item, type, watched));
			const watchedSet = new Set(watched);
			if (
				marquee &&
				(item.temp ||
					marquee.removed !== stremio.removed ||
					marquee.watched.some((key) => !watchedSet.has(key)))
			) {
				plan.truncated = true;
			}
		}

		plan.snapshot[id] = stremio;
	}

	return plan;
}

/** One title, listed, with the watched state Stremio holds for it. Never a `watched: false`. */
function listing(item: StremioItem, type: MediaType, watched: string[]): LibraryCommand {
	if (type === 'movie') {
		// A movie's watched state is its status, so a set bit means Marquee has it completed.
		return {
			type,
			id: item._id,
			removed: false,
			...(watched.length > 0 ? { status: 'completed' } : {})
		};
	}

	const episodes = watched
		.map((key) => coordinateOf(item._id, key))
		.filter((coordinate) => coordinate !== null)
		.map((coordinate) => ({ ...coordinate, watched: true }));

	return { type, id: item._id, removed: false, ...(episodes.length > 0 ? { episodes } : {}) };
}

/**
 * What one stored field says, or why it cannot be read against `keys`. The reason is the caller's:
 * a shorter ordering is healed by looking the catalogue up again, a field that fits no ordering of
 * its own universe is not.
 */
type WatchedRead = { watched: string[] } | { unreadable: 'stale-ordering' | 'unreadable-field' };

/**
 * The watched set a serialized bitfield names, or why it cannot be read against `keys`.
 *
 * The format is `{lastVideoId}:{length}:{buffer}` — a universe, its size and the bits over it. A field
 * is only readable against an ordering it can line up with: its last video has to be known and sit no
 * further along ours than its own length allows, and it must not name a longer universe than we have —
 * reading that one would drop bits we cannot see. A field whose ordering gained a video at the front is
 * the case to be careful of: `decode` refuses it rather than answering the blank set the library this
 * replaces used to, which read as a well-formed "nothing watched" and was written back over the
 * user's history on the next pass.
 */
function readWatched(serialized: string | undefined, keys: string[]): WatchedRead {
	const unreadable = { unreadable: 'unreadable-field' } as const;

	// An item never played carries no bitfield at all: nothing is watched, rather than unknown.
	if (serialized === '') return { watched: [] };
	// Absent, or not a string: a body that is not the shape this module reads, never a crash.
	if (typeof serialized !== 'string') return unreadable;

	const header = headerOf(serialized);
	if (!header) return unreadable;

	// Decode first so valid all-zero bitfields (including `"undefined:1:..."` from empty-catalog
	// upcoming shows) resolve as unwatched instead of triggering stale-ordering refetches.
	const watched = decode(serialized, keys);
	if (watched) return { watched };

	// A non-zero field over a longer catalogue or missing anchor is the one thing a fresh look-up
	// can heal; everything else is the field's own problem.
	if (header.length > keys.length || keys.indexOf(header.lastId) < 0) {
		return { unreadable: 'stale-ordering' };
	}

	return unreadable;
}

/** Whether Stremio records a movie as watched (`timesWatched > 0` or `flaggedWatched > 0`). */
function isMovieWatchedInStremio(state: StremioItem['state']): boolean {
	return (state?.timesWatched ?? 0) > 0 || (state?.flaggedWatched ?? 0) > 0;
}

/** Whether a movie still carries a legacy 1-bit `state.watched` entry from before movie flags. */
function hasLegacyMovieBit(id: string, state: StremioItem['state']): boolean {
	return (
		typeof state?.watched === 'string' &&
		state.watched !== '' &&
		decode(state.watched, [id])?.includes(id) === true
	);
}

/**
 * Returns an `_mtime` strictly newer than `existing` at Stremio's 1-second timestamp resolution
 * (and never older than `nowIso`), so clients pull a bridge write instead of pushing an older copy back.
 */
function nextMtime(existing: string | undefined, nowIso: string): string {
	const nowMs = Date.parse(nowIso);
	const existingMs = existing ? Date.parse(existing) : Number.NaN;
	if (!Number.isFinite(existingMs)) return nowIso;
	const minNextMs = (Math.floor(existingMs / 1000) + 1) * 1000;
	return new Date(Math.max(Number.isFinite(nowMs) ? nowMs : Date.now(), minNextMs)).toISOString();
}

/** Same tombstone flag and same watched set. Order is the catalogue's, so compare as sets. */
export function agrees(a: SnapshotItem, b: SnapshotItem): boolean {
	if (a.removed !== b.removed) return false;
	const setA = new Set(a.watched);
	const setB = new Set(b.watched);
	if (setA.size !== setB.size) return false;
	return [...setB].every((key) => setA.has(key));
}
