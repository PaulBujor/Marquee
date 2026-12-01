/**
 * Cinemeta's catalogue, as the bridge reads it: `GET /meta/{type}/{id}.json` →
 * `{ meta: { id, type, name, poster, videos: [{ id, season, episode, … }] } }`.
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
	/** Movie ids the catalogue carries. A movie has no catalogue of its own, only the fields above. */
	movies?: string[];
	/** Per id, the name the catalogue renders. An id with no entry is named by its id. */
	names?: Record<string, string>;
}

/** `/meta/series/tt0944947.json` — path segments, as Cinemeta serves them. */
const META_PATH = /\/meta\/(movie|series)\/([^/.]+)\.json$/;

/** Cinemeta's own poster host, the one Stremio renders a library from. */
const posterFor = (id: string): string => `https://images.metahub.space/poster/medium/${id}/img`;

export function cinemetaApi(options: CinemetaOptions = {}): CinemetaApi {
	const requests: string[] = [];
	const series = options.series ?? {};
	const movies = new Set(options.movies ?? []);
	const names = options.names ?? {};

	return {
		requests,
		async fetch(input: RequestInfo | URL): Promise<Response> {
			const request = input instanceof Request ? input : new Request(input);
			requests.push(request.url);

			const [, type = '', id = ''] = META_PATH.exec(new URL(request.url).pathname) ?? [];
			const keys = series[id];
			// A movie the catalogue does not carry and a series it does not carry both answer 404.
			if (type === 'series' ? !keys : !movies.has(id))
				return new Response('Not found', { status: 404 });

			return Response.json({
				meta: {
					id,
					type,
					name: names[id] ?? id,
					poster: posterFor(id),
					videos: (keys ?? []).map((key) => ({
						id: key,
						season: Number(key.split(':')[1]),
						episode: Number(key.split(':')[2])
					}))
				}
			});
		}
	};
}
