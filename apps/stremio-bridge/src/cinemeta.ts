/**
 * Cinemeta: the catalogue ordering a series' watched bitfield is indexed by.
 *
 * Stremio's bitfield has no keys in it, only positions, so decoding one needs the *same* video list
 * Stremio wrote it against. That list comes from Cinemeta — the catalog Stremio itself reads — and
 * the order of `meta.videos` is the order the bits are in.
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

/**
 * A series' video ids in catalogue order (`tt…:1:1`, …), or null when the catalogue has no
 * ordering for it — an unknown id, or a body that is not the shape below. Null is not an empty
 * catalogue: the merge reports it as a conflict rather than reading "nothing watched".
 *
 * A request that cannot be made at all throws, because that is an outage: the room's alarm backs
 * off and the pass runs again, rather than merging against the series it happened to read.
 */
export async function videoKeys(client: CinemetaClient, id: string): Promise<string[] | null> {
	// The id comes from a library item, so it is checked before it becomes a URL path.
	if (!isImdbId(id)) return null;

	const fetchImpl = client.fetchImpl ?? fetch;
	const response = await fetchImpl(`${client.cinemetaApi}/meta/series/${id}.json`, {
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	// Cinemeta answers 404 for a series it does not carry, with no body worth reading.
	if (!response.ok) return null;

	const body = (await response.json().catch(() => null)) as { meta?: { videos?: unknown } } | null;
	const videos = body?.meta?.videos;
	if (!Array.isArray(videos)) return null;

	const keys = videos
		.map((video) => (video as { id?: unknown } | null)?.id)
		.filter((key): key is string => typeof key === 'string' && key !== '');

	// A bitfield gives each position meaning, so a repeated video would put two bits on one key.
	// Every other field of a video (`season`, `episode`, …) is irrelevant: the id is the position.
	return keys.length > 0 ? [...new Set(keys)] : null;
}
