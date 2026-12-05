/**
 * The account client: Stremio's own API, read and written through one module.
 *
 * `api.strem.io` appears here and nowhere else. The write API is unofficial, so every shape below
 * comes from the probe in `scripts/` and is asserted back by the double in `testing/stremio.ts`.
 *
 * Application errors arrive as **HTTP 200** with an `error` envelope — including for a key Stremio
 * does not know — so a status code alone never says whether a call worked.
 */

const REQUEST_TIMEOUT_MS = 10_000;
export const STREMIO_LINK_API_URL = 'https://link.stremio.com/api/v2';
const LINK_CODE_PATTERN = /^[A-Za-z0-9]{4,16}$/;

/** One request writes at most this many items. The write API documents no ceiling; a batch does. */
const PUT_ITEMS_MAX = 50;

/** The collection everything here reads and writes: the user's library. */
export const LIBRARY = 'libraryItem';

export type LibraryItemType = 'movie' | 'series' | 'channel' | 'tv';

export interface LibraryItemState {
	lastWatched?: string;
	timeWatched?: number;
	timeOffset?: number;
	overallTimeWatched?: number;
	timesWatched?: number;
	flaggedWatched?: number;
	duration?: number;
	/** The last video played. `video_id` on the wire — snake_case, as Stremio actually sends it. */
	video_id: string;
	/** Serialized watched bitfield — build it with `watchedBitfield()`, never by hand. */
	watched: string;
	lastVidReleased?: string;
	noNotif?: boolean;
	/** Present on items played from the player, even movies. */
	season?: number;
	episode?: number;
}

export interface LibraryItemBehaviorHints {
	defaultVideoId?: string;
	featuredVideoId?: string;
	hasScheduledVideos: boolean;
}

/** A library item as Stremio stores it. `datastorePut` replaces the whole record it writes. */
export interface LibraryItem {
	_id: string;
	name: string;
	type: LibraryItemType;
	poster?: string;
	posterShape?: 'poster' | 'landscape' | 'square';
	removed: boolean;
	temp: boolean;
	_ctime?: string;
	_mtime?: string;
	state: LibraryItemState;
	behaviorHints?: LibraryItemBehaviorHints;
}

/** `[[id, mtime], …]`: the change index `datastoreMeta` answers with, one entry per stored item. */
export type MetaEntry = [string, number];

export interface StremioClient {
	/**
	 * The account API's base (`https://api.strem.io/api`). Passed in rather than read from the
	 * Worker's env, so dev, preview and a test double are the same code path.
	 */
	stremioApi: string;
	/** The user's `authKey` — the credential Stremio itself authorises with. */
	authKey: string;
	/** Injected so tests never reach the network; defaults to the global `fetch`. */
	fetchImpl?: typeof fetch;
}

/**
 * A failed call. `code` is the envelope's own error code, with two of ours: **0** means there was
 * no answer at all (the request threw or timed out) and **-1** that the answer was not a shape this
 * module reads. 5992 is "Sync disabled", which Stremio also returns for a key it does not know.
 */
export class StremioError extends Error {
	readonly code: number;

	constructor(code: number, message: string) {
		super(message);
		this.name = 'StremioError';
		this.code = code;
	}
}

/**
 * The collection's change index, one entry per stored item.
 *
 * Sent with no options on purpose: `all` is not "every entry" here, it makes Stremio answer with the
 * whole collection instead of the index — measured, not inferred — so a reader that sends it gets
 * library items typed as `MetaEntry`. The index is already every entry.
 */
export async function datastoreMeta(client: StremioClient): Promise<MetaEntry[]> {
	const result = await call(client, 'datastoreMeta', {});

	// A 200 whose `result` is not an array is an upstream we do not understand, not an empty index.
	if (!Array.isArray(result)) throw new StremioError(-1, 'Stremio answered without an index');
	return result as MetaEntry[];
}

/**
 * The whole library, or just `ids`. Every field is read through `reconcile`'s narrowed view, which
 * validates what it uses, and an id Stremio no longer holds is simply not in the answer.
 */
export async function datastoreGet(
	client: StremioClient,
	options: { ids?: string[] } = {}
): Promise<LibraryItem[]> {
	const result = await call(
		client,
		'datastoreGet',
		options.ids ? { ids: options.ids } : { all: true }
	);

	if (!Array.isArray(result)) throw new StremioError(-1, 'Stremio answered without a library');
	return result as LibraryItem[];
}

/**
 * Writes whole items, one request per `PUT_ITEMS_MAX`.
 *
 * A put **replaces** the record (the probe proved it: the fields left out are dropped), so `items`
 * must be the items exactly as they were read. Chunked because the write API has no documented
 * batch ceiling, while a request is the unit Stremio rate-limits and the Worker counts.
 */
export async function datastorePut<T extends { _id: string }>(
	client: StremioClient,
	items: readonly T[]
): Promise<void> {
	// The client never inspects an item, only serializes it: what a put must carry is the caller's
	// problem, and every type that has an `_id` is one.
	for (let index = 0; index < items.length; index += PUT_ITEMS_MAX) {
		await call(client, 'datastorePut', { changes: items.slice(index, index + PUT_ITEMS_MAX) });
	}
}

/** One call, unwrapped: the envelope's `result`, or a `StremioError` carrying its `error`. */
async function call(
	client: StremioClient,
	name: string,
	body: Record<string, unknown>
): Promise<unknown> {
	const fetchImpl = client.fetchImpl ?? fetch;

	let response: Response;
	try {
		response = await fetchImpl(`${client.stremioApi}/${name}`, {
			method: 'POST',
			redirect: 'manual',
			headers: { 'content-type': 'application/json' },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			body: JSON.stringify({ authKey: client.authKey, collection: LIBRARY, ...body })
		});
	} catch (thrown) {
		// No answer at all, so there is no code to carry: 0 is what a caller treats as a wait.
		throw new StremioError(
			0,
			`could not reach Stremio (${thrown instanceof Error ? thrown.name : 'unknown error'})`
		);
	}

	// Read regardless of the status: Stremio answers application errors with 200 plus an `error`.
	const envelope = (await response.json().catch(() => null)) as {
		result?: unknown;
		error?: { code?: unknown; message?: unknown };
	} | null;

	if (envelope?.error) {
		const { code, message } = envelope.error;
		throw new StremioError(
			typeof code === 'number' ? code : -1,
			typeof message === 'string' && message !== '' ? message : 'Stremio refused the request'
		);
	}

	// A body with neither `result` nor `error` is not an empty answer, it is a shape we do not read.
	if (envelope?.result === undefined) {
		if (!response.ok)
			throw new StremioError(response.status, `Stremio answered HTTP ${response.status}`);
		throw new StremioError(-1, 'Stremio answered in a shape we do not recognise');
	}

	return envelope.result;
}

export interface StremioLinkSession {
	code: string;
	link: string;
}

/** Starts a Stremio device/browser linking session via `link.stremio.com/api/v2/create`. */
export async function createLinkCode(
	options: { linkApi?: string; fetchImpl?: typeof fetch } = {}
): Promise<StremioLinkSession> {
	const linkApi = options.linkApi ?? STREMIO_LINK_API_URL;
	const fetchImpl = options.fetchImpl ?? fetch;

	let response: Response;
	try {
		response = await fetchImpl(`${linkApi}/create?type=Create`, {
			method: 'GET',
			redirect: 'manual',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	} catch (thrown) {
		throw new StremioError(
			0,
			`could not reach Stremio (${thrown instanceof Error ? thrown.name : 'unknown error'})`
		);
	}

	const envelope = (await response.json().catch(() => null)) as {
		result?: { code?: unknown; link?: unknown };
		error?: { code?: unknown; message?: unknown };
	} | null;

	if (envelope?.error) {
		throw new StremioError(
			typeof envelope.error.code === 'number' ? envelope.error.code : -1,
			typeof envelope.error.message === 'string' && envelope.error.message !== ''
				? envelope.error.message
				: 'Stremio refused the request'
		);
	}
	if (!response.ok)
		throw new StremioError(response.status, `Stremio answered HTTP ${response.status}`);

	const code = envelope?.result?.code;
	const link = envelope?.result?.link;
	if (typeof code !== 'string' || !LINK_CODE_PATTERN.test(code) || typeof link !== 'string') {
		throw new StremioError(-1, 'Stremio answered in a shape we do not recognise');
	}

	let parsedLink: URL;
	try {
		parsedLink = new URL(link);
	} catch {
		throw new StremioError(-1, 'Stremio returned an invalid authorization link');
	}
	const expectedOrigin = new URL(linkApi).origin;
	if (parsedLink.protocol !== 'https:' || parsedLink.origin !== expectedOrigin) {
		throw new StremioError(-1, 'Stremio returned an untrusted authorization link');
	}

	return { code, link: parsedLink.toString() };
}

/** Polls a Stremio link code once to exchange browser approval for an `authKey`. */
export async function readLinkCode(
	code: string,
	options: { linkApi?: string; fetchImpl?: typeof fetch } = {}
): Promise<{ status: 'ok'; authKey: string } | { status: 'pending' }> {
	if (!LINK_CODE_PATTERN.test(code)) {
		throw new StremioError(-1, 'Invalid Stremio link code');
	}

	const linkApi = options.linkApi ?? STREMIO_LINK_API_URL;
	const fetchImpl = options.fetchImpl ?? fetch;

	let response: Response;
	try {
		response = await fetchImpl(`${linkApi}/read?type=Read&code=${encodeURIComponent(code)}`, {
			method: 'GET',
			redirect: 'manual',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	} catch (thrown) {
		throw new StremioError(
			0,
			`could not reach Stremio (${thrown instanceof Error ? thrown.name : 'unknown error'})`
		);
	}

	const envelope = (await response.json().catch(() => null)) as {
		result?: { authKey?: unknown };
		error?: { code?: unknown; message?: unknown };
	} | null;

	// Stremio returns code 101 ("Invalid or expired token") until the browser session approves the code.
	if (envelope?.error) {
		if (envelope.error.code === 101) return { status: 'pending' };
		throw new StremioError(
			typeof envelope.error.code === 'number' ? envelope.error.code : -1,
			typeof envelope.error.message === 'string' && envelope.error.message !== ''
				? envelope.error.message
				: 'Stremio refused the request'
		);
	}
	if (!response.ok)
		throw new StremioError(response.status, `Stremio answered HTTP ${response.status}`);

	const authKey = envelope?.result?.authKey;
	if (typeof authKey === 'string' && authKey.length > 0) {
		return { status: 'ok', authKey };
	}

	throw new StremioError(-1, 'Stremio answered in a shape we do not recognise');
}
