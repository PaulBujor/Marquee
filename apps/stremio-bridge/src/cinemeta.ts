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
 * A title's catalogue entry, or null when the catalogue has no usable one — an unknown id, or a body
 * that is not the shape below. Null is not an empty entry: a create is skipped rather than built
 * without the metadata Stremio would render.
 *
 * A request that cannot be made at all throws, because that is an outage: the room's alarm backs
 * off and the pass runs again, rather than merging against the series it happened to read.
 */
export async function metaOf(
	client: CinemetaClient,
	type: 'movie' | 'series',
	id: string
): Promise<CinemetaMeta | null> {
	// The id comes from a library item or a Marquee entry, so it is checked before it becomes a URL path.
	if (!isImdbId(id)) return null;

	const fetchImpl = client.fetchImpl ?? fetch;
	const response = await fetchImpl(`${client.cinemetaApi}/meta/${type}/${id}.json`, {
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	// Cinemeta answers 404 for a title it does not carry, with no body worth reading.
	if (!response.ok) return null;

	const body = (await response.json().catch(() => null)) as {
		meta?: { name?: unknown; poster?: unknown; videos?: unknown };
	} | null;
	const meta = body?.meta;
	if (typeof meta?.name !== 'string' || meta.name === '') return null;

	const videos = Array.isArray(meta.videos)
		? meta.videos
				.map((video) => (video as { id?: unknown } | null)?.id)
				.filter((key): key is string => typeof key === 'string' && key !== '')
		: [];

	return {
		name: meta.name,
		poster: typeof meta.poster === 'string' && meta.poster !== '' ? meta.poster : null,
		// A bitfield gives each position meaning, so a repeated video would put two bits on one key.
		// Every other field of a video (`season`, `episode`, …) is irrelevant: the id is the position.
		videos: [...new Set(videos)]
	};
}

/**
 * A series' video ids in catalogue order (`tt…:1:1`, …), or null when the catalogue has no ordering
 * for it — an unknown id, or one it lists no episodes for. Null is not an empty catalogue: the merge
 * reports it as a conflict rather than reading "nothing watched".
 */
export async function videoKeys(client: CinemetaClient, id: string): Promise<string[] | null> {
	const meta = await metaOf(client, 'series', id);

	return meta && meta.videos.length > 0 ? meta.videos : null;
}
