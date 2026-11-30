/**
 * Cinemeta's catalogue, as the bridge reads it: `GET /meta/series/{id}.json` →
 * `{ meta: { id, type, videos: [{ id, season, episode, … }] } }`.
 *
 * The order of `videos` is the whole point — a series' watched bitfield is indexed by it — so the
 * double answers in exactly the order it was given and carries the extra fields the bridge ignores.
 */

export interface CinemetaApi {
	/** A drop-in for the bridge's `fetch` dependency. */
	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
	/** Every URL requested, in order. */
	requests: string[];
}

export interface CinemetaOptions {
	/** Per series id, its video ids in catalogue order. */
	series?: Record<string, string[]>;
}

/** `/meta/series/tt0944947.json` — path segments, as Cinemeta serves them. */
const SERIES_PATH = /\/meta\/series\/([^/.]+)\.json$/;

export function cinemetaApi(options: CinemetaOptions = {}): CinemetaApi {
	const requests: string[] = [];
	const series = options.series ?? {};

	return {
		requests,
		async fetch(input: RequestInfo | URL): Promise<Response> {
			const request = input instanceof Request ? input : new Request(input);
			requests.push(request.url);

			const id = SERIES_PATH.exec(new URL(request.url).pathname)?.[1] ?? '';
			const keys = series[id];
			if (!keys) return new Response('Not found', { status: 404 });

			return Response.json({
				meta: {
					id,
					type: 'series',
					videos: keys.map((key) => ({
						id: key,
						season: Number(key.split(':')[1]),
						episode: Number(key.split(':')[2])
					}))
				}
			});
		}
	};
}
