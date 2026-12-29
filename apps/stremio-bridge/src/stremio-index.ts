/**
 * Stremio's side of a pass, kept between passes: every stored item's change marker and the fields a
 * merge decision reads.
 *
 * `datastoreMeta` answers `[[id, mtime], …]` — one entry per stored item — so a pass only has to read
 * the items whose `mtime` moved plus the titles Marquee has moved away from; the rest of "Stremio now"
 * is this map. It records what was *read*, never what was agreed, so a pass that fails after writing
 * it costs the next one a re-read rather than a decision made on a map nobody verified.
 */
import { type MarqueeTitle, type Snapshot, type StremioItem } from './reconcile';
import { type LibraryItem, type MetaEntry, normalizeMtime } from './stremio';

/**
 * Bumped when an entry stops saying what the merge reads, so a map recorded before the change is
 * rebuilt by one full pull instead of being trusted for the ids it cannot describe.
 */
export const STREMIO_INDEX_VERSION = 2;

/**
 * The most ids one `datastoreGet` may carry. The id list is a request body, so this is what keeps a
 * pass that believes its whole library changed to one bounded read; past it the whole library is read
 * instead — the read a delta replaces — rather than a partial one whose unfetched ids would be
 * recorded as agreement and skipped for ever.
 */
export const CHANGED_IDS_MAX = 200;

/** One stored item, as the merge reads it. */
export interface StremioIndexEntry {
	/** Stremio's own change marker: what a delta compares the meta index's entries against. */
	mtime: number;
	/** The merge reads it: a series needs a catalogue ordering, and `channel`/`tv` are never touched. */
	type: StremioItem['type'];
	removed: boolean;
	/** Played but never added to the library, which Marquee can only hold as tracked. */
	temp: boolean;
	/** The watched bitfield exactly as Stremio stores it, so a decode uses the same field it wrote. */
	watched: string;
	/** The last video played, kept with the rest of the item's state. */
	video_id: string;
	/** Movie completion counter from `state.timesWatched`. */
	timesWatched: number;
	/** Movie completion flag from `state.flaggedWatched`. */
	flaggedWatched: number;
}

/** Per item, by id. For a pass that reads by id, this map *is* "Stremio now". */
export type StremioIndex = Record<string, StremioIndexEntry>;

export interface StremioIndexRecord {
	version: number;
	items: StremioIndex;
}

/**
 * The stored map, or `null` when it cannot be trusted — which a pass answers with the whole library.
 * Storage is the one thing here that a version cannot migrate on its own, and a delta computed
 * against a map with a missing or unreadable entry would record agreement for an item never read.
 */
export function readIndexRecord(stored: unknown): StremioIndex | null {
	const record = stored as Partial<StremioIndexRecord> | null;
	if (typeof record !== 'object' || record === null) return null;
	if (record.version !== STREMIO_INDEX_VERSION) return null;

	const items = record.items;
	if (typeof items !== 'object' || items === null) return null;

	return Object.values(items).every(isEntry) ? items : null;
}

/**
 * Returns a short, PII-free reason describing why a stored index record failed validation, or
 * `null` when the record is valid. Only field names and primitive type names are included.
 */
export function describeInvalidIndexRecord(stored: unknown): string | null {
	const record = stored as Partial<StremioIndexRecord> | null;
	if (typeof record !== 'object' || record === null) return `record:${typeof record}`;
	if (record.version !== STREMIO_INDEX_VERSION) return `version:${String(record.version)}`;

	const items = record.items;
	if (typeof items !== 'object' || items === null) return `items:${typeof items}`;

	for (const value of Object.values(items)) {
		const reason = invalidEntryReason(value);
		if (reason !== null) return reason;
	}
	return null;
}

function invalidEntryReason(value: unknown): string | null {
	const entry = value as Partial<Record<keyof StremioIndexEntry, unknown>> | null;
	if (typeof entry !== 'object' || entry === null) return `entry:${typeof entry}`;
	if (typeof entry.mtime !== 'number' || !Number.isFinite(entry.mtime))
		return `mtime:${typeof entry.mtime}`;
	if (typeof entry.removed !== 'boolean') return `removed:${typeof entry.removed}`;
	if (typeof entry.temp !== 'boolean') return `temp:${typeof entry.temp}`;
	if (typeof entry.watched !== 'string') return `watched:${typeof entry.watched}`;
	if (typeof entry.video_id !== 'string') return `video_id:${typeof entry.video_id}`;
	if (typeof entry.timesWatched !== 'number' || !Number.isFinite(entry.timesWatched))
		return `timesWatched:${typeof entry.timesWatched}`;
	if (typeof entry.flaggedWatched !== 'number' || !Number.isFinite(entry.flaggedWatched))
		return `flaggedWatched:${typeof entry.flaggedWatched}`;
	if (typeof entry.type !== 'string' || entry.type.length === 0) return `type:${typeof entry.type}`;
	return null;
}

function isEntry(value: unknown): value is StremioIndexEntry {
	return invalidEntryReason(value) === null;
}

function dedupeMeta(meta: readonly MetaEntry[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const [id, mtime] of meta) {
		map.set(id, normalizeMtime(mtime));
	}
	return map;
}

/** Deterministic, deduplicated serialization of a `datastoreMeta` index for digest comparison. */
export function canonicalMetaString(meta: readonly MetaEntry[]): string {
	return [...dedupeMeta(meta).entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([id, mtime]) => `${id}\t${mtime}`)
		.join('\n');
}

/** True when Stremio's change index cannot be assumed identical to the stored map. */
export function stremioMetaChanged(previous: StremioIndex | null, meta: MetaEntry[]): boolean {
	if (previous === null) return true;
	const metaMap = dedupeMeta(meta);
	if (metaMap.size !== Object.keys(previous).length) return true;
	for (const [id, mtime] of metaMap) {
		if (previous[id]?.mtime !== mtime) return true;
	}
	return false;
}

/**
 * The ids this pass reads by id, or `null` when it has to read the whole library.
 *
 * There are two reasons a pass reads a Stremio item: its `mtime` moved (or the map has never seen
 * it), and the merge may *write* it — a put is the whole item, so a title Marquee has moved away
 * from the agreement on has to be one this pass actually read. Reading one too many costs a
 * subrequest; reading one too few writes the map's five fields over a real item, dropping its name,
 * poster and timestamps.
 */
export function changedIds(
	previous: StremioIndex,
	meta: MetaEntry[],
	titles: readonly MarqueeTitle[],
	snapshot: Snapshot
): string[] | null {
	const ids = new Set<string>();

	for (const [id, mtime] of meta) if (previous[id]?.mtime !== mtime) ids.add(id);

	for (const title of titles) {
		const entry = previous[title.id];
		const agreed = snapshot[title.id];
		// No item, or nothing agreed yet: the merge tells Marquee, or plans a create. Neither is a put.
		if (!entry || !agreed) continue;
		// A `temp` item is written whenever it is agreed on, to promote it into the user's library.
		// Only a tombstone change or an episode/movie addition in Marquee requires a put — an un-watch
		// in Marquee is retained by the union, so re-reading the item every pass would be a no-op.
		const agreedSet = new Set(agreed.watched);
		const marqueeAddedWatch = title.watched.some((key) => !agreedSet.has(key));
		const needsMovieUpgrade =
			title.type === 'movie' &&
			title.watched.includes(title.id) &&
			entry.timesWatched === 0 &&
			entry.flaggedWatched === 0 &&
			entry.watched !== '';
		if (!entry.temp && title.removed === agreed.removed && !marqueeAddedWatch && !needsMovieUpgrade)
			continue;
		ids.add(title.id);
	}

	return ids.size > CHANGED_IDS_MAX ? null : [...ids];
}

/**
 * Stremio's side as this pass knows it: the map to record, and the items the merge reads.
 *
 * `previous` is the map the delta was computed against, or `null` when this pass read the whole
 * library — a full pull's map is built from the library alone, so an id the meta index still names
 * but the read did not return is not resurrected from the last map. An id the meta index no longer
 * lists leaves the map, which is how a removal reaches the merge as an absence.
 */
export function stremioSide(
	previous: StremioIndex | null,
	meta: MetaEntry[],
	fetched: readonly LibraryItem[]
): { index: StremioIndex; items: StremioItem[] } {
	const full = new Map(fetched.map((item) => [item._id, item]));
	const mtimes = new Map(meta);
	const ids = previous ? meta.map(([id]) => id) : [...full.keys()];
	const index: StremioIndex = {};
	const items: StremioItem[] = [];

	for (const id of ids) {
		const mtime = mtimes.get(id) ?? 0;
		const item = full.get(id);
		// An unchanged item is what the map already says, with the marker Stremio just answered.
		const entry = item ? entryOf(item, mtime) : previous?.[id] && { ...previous[id], mtime };
		if (!entry) continue;

		index[id] = entry;
		// The item this pass read, not the narrowed copy: a put is the whole record, and this is the
		// only place its body comes from.
		items.push(item ?? itemOf(id, entry));
	}

	return { index, items };
}

/** One item, narrowed to what a merge decision reads and coerced so it always passes validation. */
function entryOf(item: LibraryItem, mtime: number): StremioIndexEntry {
	return {
		mtime: normalizeMtime(mtime),
		type: typeof item.type === 'string' && item.type.length > 0 ? item.type : 'other',
		removed: Boolean(item.removed),
		temp: Boolean(item.temp),
		// An item never played carries no field at all, which reads as the empty watched set — the same
		// reading the merge gives an empty string.
		watched: typeof item.state?.watched === 'string' ? item.state.watched : '',
		video_id: typeof item.state?.video_id === 'string' ? item.state.video_id : '',
		timesWatched:
			typeof item.state?.timesWatched === 'number' && Number.isFinite(item.state.timesWatched)
				? item.state.timesWatched
				: 0,
		flaggedWatched:
			typeof item.state?.flaggedWatched === 'number' && Number.isFinite(item.state.flaggedWatched)
				? item.state.flaggedWatched
				: 0
	};
}

/** The merge's view of an item this pass did not read, rebuilt from the map. */
function itemOf(id: string, entry: StremioIndexEntry): StremioItem {
	return {
		_id: id,
		type: entry.type,
		temp: entry.temp,
		removed: entry.removed,
		state: {
			watched: entry.watched,
			video_id: entry.video_id,
			timesWatched: entry.timesWatched,
			flaggedWatched: entry.flaggedWatched
		}
	};
}
