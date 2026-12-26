/**
 * Cinemeta: Stremio's own catalogue, read for the two things this bridge cannot derive.
 *
 * Stremio's bitfield has no keys in it, only positions, so decoding one needs the *same* video list
 * Stremio wrote it against. And a title Stremio has never had has no item to echo, so the fields a
 * library view renders — its name, its poster — have to come from the catalogue Stremio itself reads.
 */
import { isImdbId } from './addon';

/** Cinemeta's own API, not Stremio's account API: the same catalog Stremio's client reads. */
export const CINEMETA_API_URL = 'https://v3-cinemeta.strem.io';

const REQUEST_TIMEOUT_MS = 10_000;

export interface CinemetaClient {
	cinemetaApi: string;
	/** Injected so tests never reach the network; defaults to the global `fetch`. */
	fetchImpl?: typeof fetch;
}

/** What one title's catalogue entry says, narrowed to what a create supplies and the merge decodes. */
export interface CinemetaMeta {
	name: string;
	/** The poster Stremio renders. Null when the catalogue carries none, never a placeholder. */
	poster: string | null;
	/** Video ids in catalogue order; empty for a movie, and for a series with no listed episodes. */
	videos: string[];
}

/**
 * What one look-up answered. Three outcomes, because two of them are not the same thing:
 *
 * - `found` — a usable entry.
 * - `missing` — an *answered* question: a 404, or a 200 whose body carries no name (the measured
 *   wrong-type answer — `tt0133093` as *series* is a 200 with no name). Remembered, because asking
 *   again gets the same answer for the price of a subrequest.
 * - `error` — no answer at all: a network failure or a 5xx. Never remembered, only retried.
 *
 * Collapsing them into one `null` is what let a title the catalogue will never carry look like a bad
 * minute, and made the create queue re-ask it on every pass.
 */
export type CatalogueLookup =
	| { outcome: 'found'; meta: CinemetaMeta }
	| { outcome: 'missing' }
	| { outcome: 'error'; error: unknown };

/**
 * A title's catalogue entry, or the reason there is none. `missing` is a create skipped rather than
 * built without the metadata Stremio would render, and `error` is a look-up the caller must not
 * record: an outage asked nothing, so the title is planned again next pass.
 */
export async function metaOf(
	client: CinemetaClient,
	type: 'movie' | 'series',
	id: string
): Promise<CatalogueLookup> {
	// The id comes from a library item or a Marquee entry, so it is checked before it becomes a URL path.
	if (!isImdbId(id)) return { outcome: 'missing' };

	const fetchImpl = client.fetchImpl ?? fetch;
	let response: Response;
	try {
		response = await fetchImpl(`${client.cinemetaApi}/meta/${type}/${id}.json`, {
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	} catch (error) {
		return { outcome: 'error', error };
	}

	// Cinemeta answers 404 for a title it does not carry: that is its answer, with no body worth reading.
	if (response.status === 404) return { outcome: 'missing' };
	// Anything else that is not ok is the catalogue failing to answer, which says nothing about the
	// title — the one case that must never be remembered as a miss.
	if (!response.ok)
		return { outcome: 'error', error: new Error(`Cinemeta answered ${response.status}`) };

	const body = (await response.json().catch(() => null)) as {
		meta?: { name?: unknown; poster?: unknown; videos?: unknown };
	} | null;
	// A body with no name is the wrong-type answer, not an entry: it renders nothing.
	const meta = body?.meta;
	if (typeof meta?.name !== 'string' || meta.name === '') return { outcome: 'missing' };

	const videos = Array.isArray(meta.videos) ? sortVideos(meta.videos) : [];

	return {
		outcome: 'found',
		meta: {
			name: meta.name,
			poster: typeof meta.poster === 'string' && meta.poster !== '' ? meta.poster : null,
			// A bitfield gives each position meaning, so duplicates are dropped after sorting.
			videos
		}
	};
}

function compareNum(a: number, b: number): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Sorts videos by `(season, episode, released)` to match stremio-core's `watched_bitfield()`
 * comparator, with missing values sorting first, then deduplicates video ids.
 */
function sortVideos(raw: unknown[]): string[] {
	const entries: { id: string; season: number; episode: number; released: number }[] = [];
	for (const item of raw) {
		const video = item as {
			id?: unknown;
			season?: unknown;
			episode?: unknown;
			number?: unknown;
			released?: unknown;
		} | null;
		if (typeof video?.id !== 'string' || video.id === '') continue;

		const season =
			typeof video.season === 'number' && Number.isFinite(video.season)
				? video.season
				: Number.NEGATIVE_INFINITY;
		const episode =
			typeof video.episode === 'number' && Number.isFinite(video.episode)
				? video.episode
				: typeof video.number === 'number' && Number.isFinite(video.number)
					? video.number
					: Number.NEGATIVE_INFINITY;
		const releasedMs = typeof video.released === 'string' ? Date.parse(video.released) : Number.NaN;
		const released = Number.isFinite(releasedMs) ? releasedMs : Number.NEGATIVE_INFINITY;

		entries.push({ id: video.id, season, episode, released });
	}

	entries.sort(
		(a, b) =>
			compareNum(a.season, b.season) ||
			compareNum(a.episode, b.episode) ||
			compareNum(a.released, b.released)
	);

	return [...new Set(entries.map((entry) => entry.id))];
}

/**
 * How long a miss stands before the title is asked about again. Deliberately a memory rather than a
 * tombstone: Cinemeta does add titles, so a title it now carries has to be able to heal.
 */
export const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Bumped when a stored miss stops meaning what it says, so a record written before it is discarded. */
export const MISSES_VERSION = 1;

/** Per id, when the catalogue answered that it does not carry the title. */
export type CatalogueMisses = Record<string, { at: string }>;

export interface MissesRecord {
	version: number;
	items: CatalogueMisses;
}

/**
 * The stored misses, or `null` when the value is not one this version can read. One unreadable entry
 * discards the whole record, the same discipline as `stremio-index`: a map half-believed is a map
 * that skips look-ups nobody can account for. What a caller does with the `null` is the difference —
 * see `MissStore` in `pass.ts`, which asks again rather than refusing the pass.
 */
export function readMissesRecord(stored: unknown): CatalogueMisses | null {
	const record = stored as Partial<MissesRecord> | null;
	if (typeof record !== 'object' || record === null) return null;
	if (record.version !== MISSES_VERSION) return null;

	const items = record.items;
	if (typeof items !== 'object' || items === null) return null;

	return Object.values(items).every(isMissed) ? (items as CatalogueMisses) : null;
}

function isMissed(value: unknown): boolean {
	const at = (value as { at?: unknown } | null)?.at;

	return typeof at === 'string' && Number.isFinite(Date.parse(at));
}

/**
 * The ids whose miss still stands at `now`: answered inside `MISS_TTL_MS`. Anything older is asked
 * again, which is the whole difference between this and a tombstone.
 */
export function freshMisses(misses: CatalogueMisses, now: number): Set<string> {
	return new Set(
		Object.entries(misses)
			.filter(([, { at }]) => now - Date.parse(at) < MISS_TTL_MS)
			.map(([id]) => id)
	);
}
