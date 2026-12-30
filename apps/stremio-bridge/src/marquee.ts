/**
 * The receiver client: read a library, apply a batch of commands.
 *
 * This module knows Marquee's HTTP shapes and nothing else, so the merge that plans a batch stays
 * testable without a network and a request shape can change without touching the merge. There is no
 * retry here either: the caller owns the schedule, and a client that retried inside a reconcile
 * would hold its per-handle lock for as long as the outage lasted.
 */
import type { MediaType } from './addon';
import type { Intent, TrackingStatus } from './intent';

const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The host a bound request is addressed to. A service binding routes by binding, not by host, so this
 * is a placeholder that only has to be a syntactically valid URL. Do not "fix" it back to a public
 * one: that puts every call back on the edge, where a request with no browser user-agent is answered
 * 403 by the zone before the Worker's own auth — which answers 401 — ever runs.
 */
export const MARQUEE_INTERNAL = 'https://marquee.internal';

/** The receiver's ceilings: an oversized batch, or one item naming too many episodes, is refused. */
export const COMMAND_BATCH_MAX = 20;
export const EPISODES_MAX = 500;

/**
 * A paged read this long is not a library, it is a cursor that never ends. It is also a term in the
 * pass's subrequest budget (see `pass.ts`), not a free ceiling: at 100 entries a page this is 2,000
 * titles, and every page past that budget is one the pass cannot also spend on its writes.
 */
export const PAGES_MAX = 20;

/** How much of a refusal's `detail` travels: enough to name the item, too little to be a payload. */
const DETAIL_MAX = 200;

/** How much of a body with no `detail` travels: a block page's first words, and nothing more. */
const BODY_MAX = 120;

/**
 * A failed call. `status` is the HTTP status, or **0** when there was no answer at all — a network
 * failure or the timeout, the one case a caller must retry without a status to read.
 *
 * `ray` and `server` are who answered. A 403 from in front of the Worker rather than from it is the
 * one failure the status cannot tell apart from a dead token, and those two headers are what
 * identifies it after the fact; the body's first words travel in the message for the same reason.
 *
 * The rest classify exactly as `queue.ts` treats the inbound path: 401 is a dead token, which only
 * pairing again recovers; 403 is not — see `isDeadToken`; 429 and 5xx are a wait; 400 is a request
 * the receiver refused, so replaying the same bytes changes nothing.
 */
export class MarqueeError extends Error {
	readonly status: number;
	/** The edge's trace id, when the answer carried one. */
	readonly ray: string | null;
	/** The `server` that answered, when it named itself. */
	readonly server: string | null;

	constructor(status: number, message: string, response?: Response) {
		super(message);
		this.name = 'MarqueeError';
		this.status = status;
		this.ray = response?.headers.get('cf-ray') ?? null;
		this.server = response?.headers.get('server') ?? null;
	}
}

/**
 * Whether an answer means the stored token is dead: **only** 401, which is what our own auth path
 * answers and the one answer no retry changes. A 403 is never ours — it comes from whatever stands
 * in front of the Worker — so it says nothing about the credential and is an outage like any other.
 */
export const isDeadToken = (status: number): boolean => status === 401;

export interface MarqueeClient {
	/**
	 * The service binding to the Marquee Worker — not a URL. A bound request never crosses the public
	 * edge, so nothing standing in front of the Worker can answer it before the Worker does.
	 */
	fetcher: Fetcher;
	token: string;
}

export interface SyncProbeInstance {
	provider: string;
	instanceId: string;
}

export interface SyncProbeResult {
	sequence: number;
	syncRequestedAt: number | null;
}

export type IntegrationStatus = 'ok' | 'error' | 'auth_failed';

export type IntegrationAction =
	'added' | 'watched' | 'unwatched' | 'removed' | 'created' | 'updated' | 'conflict';

export interface IntegrationActivityItem {
	direction: 'in' | 'out';
	action: IntegrationAction;
	externalId?: string | null;
	title?: string | null;
	detail?: string | null;
	occurredAt?: string | number | null;
}

export interface IntegrationReport {
	provider: string;
	instanceId: string;
	status: IntegrationStatus;
	createdAt?: string | null;
	lastProbeAt?: string | null;
	lastRunAt?: string | null;
	lastAppliedAt?: string | null;
	lastCounts?: { applied: number; created: number; conflicted: number; skipped: number } | null;
	lastError?: string | null;
	conflicts?: { id: string; reason: string }[];
	activity?: IntegrationActivityItem[];
}

/**
 * The caller's event watermark and optional pending manual-sync timestamp: what makes "nothing to
 * reconcile" answerable for the price of one primary-key read.
 */
export async function readSyncProbe(
	client: MarqueeClient,
	instance?: SyncProbeInstance
): Promise<SyncProbeResult> {
	const url = new URL(`${MARQUEE_INTERNAL}/api/v1/sync-state`);
	if (instance) {
		url.searchParams.set('provider', instance.provider);
		url.searchParams.set('instanceId', instance.instanceId);
	}

	const answer = await request(client, { url, method: 'GET' });
	const body = answer.body as { sequence?: unknown; syncRequestedAt?: unknown } | null;
	if (typeof body?.sequence !== 'number')
		throw new MarqueeError(answer.status, 'Marquee answered without a sequence');

	return {
		sequence: body.sequence,
		syncRequestedAt: typeof body.syncRequestedAt === 'number' ? body.syncRequestedAt : null
	};
}

/**
 * The caller's event watermark: what makes "nothing to reconcile" answerable for the price of one
 * primary-key read. It moves only when the user's own events are applied, so an unchanged value is
 * a settled handle rather than a stale one.
 */
export async function readSyncState(client: MarqueeClient): Promise<number> {
	return (await readSyncProbe(client)).sequence;
}

/** Reports this instance's health, counts, conflicts, and outbound activity to Marquee. */
export async function reportIntegration(
	client: MarqueeClient,
	report: IntegrationReport
): Promise<void> {
	await request(client, {
		url: new URL(`${MARQUEE_INTERNAL}/api/v1/integrations/report`),
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(report)
	});
}

/**
 * One command in a batch: which title, and what about it changes. `Intent` already carries the
 * vocabulary, so the wire shape is that plus an address.
 */
export type LibraryCommand = { type: MediaType; id: string } & Intent;

type LibraryBatchFailureCode = 'unresolved' | 'not_found' | 'upstream_unavailable';

/** What a batch did, per title: `failed` names the ones that did not apply and why. */
export interface LibraryBatchResult {
	applied: number;
	unchanged: number;
	failed: { id: string; code: LibraryBatchFailureCode; reason: string }[];
}

/**
 * One entry of `GET /api/v1/library`, narrowed to what a caller needs to project it into Stremio's
 * vocabulary. The full shape — every timestamp, the title, the cursor — is apps/web's.
 */
export interface LibraryEntry {
	/**
	 * The title's IMDb alias, or null when none is stored. Never omitted: it is the only address
	 * Stremio has, so "no alias" has to be distinguishable from a field the reader did not get.
	 */
	imdbId: string | null;
	tracking: {
		mediaId: string;
		status: TrackingStatus;
		removed: boolean;
		statusUpdatedAt?: number;
		addedAt?: number;
	};
	media: { id: string; type: MediaType };
	/** Null for movies. `watched: false` rows are kept: an un-watch is a state, not an absence. */
	episodes: { season: number; episode: number; watched: boolean; updatedAt?: number }[] | null;
}

/**
 * Every entry the user has, walking the endpoint's cursor to the end. Records are re-read in full
 * rather than fetched by change, because a reconcile compares state, not events.
 */
export async function listLibrary(client: MarqueeClient): Promise<LibraryEntry[]> {
	return (await listLibraryWithPages(client)).entries;
}

export async function listLibraryWithPages(
	client: MarqueeClient
): Promise<{ entries: LibraryEntry[]; pages: number }> {
	const entries: LibraryEntry[] = [];
	let cursor: string | null = null;
	let status = 0;

	for (let page = 0; page < PAGES_MAX; page += 1) {
		const url = new URL(`${MARQUEE_INTERNAL}/api/v1/library`);
		if (cursor) url.searchParams.set('cursor', cursor);

		const answer = await request(client, { url, method: 'GET' });
		status = answer.status;
		if (!isPage(answer.body)) throw new MarqueeError(status, 'Marquee answered without a page');

		entries.push(...answer.body.entries);
		if (!answer.body.nextCursor) return { entries, pages: page + 1 };
		// A receiver that echoes or ignores the cursor would otherwise be paged until the Worker dies.
		if (answer.body.nextCursor === cursor)
			throw new MarqueeError(status, 'Marquee repeated a cursor');

		cursor = answer.body.nextCursor;
	}

	throw new MarqueeError(status, `Marquee library is longer than ${PAGES_MAX} pages`);
}

/**
 * Applies every command, in as many requests as the receiver's ceilings need: one item per 500
 * episodes (as `queue.ts` splits the inbound intent) and one request per `COMMAND_BATCH_MAX` items.
 * A refusal is the caller's to classify, but a batch it would refuse outright is never sent.
 */
export async function applyCommands(
	client: MarqueeClient,
	items: LibraryCommand[]
): Promise<LibraryBatchResult> {
	const total: LibraryBatchResult = { applied: 0, unchanged: 0, failed: [] };

	for (const batch of chunk(splitCommands(items), COMMAND_BATCH_MAX)) {
		const answer = await request(client, {
			url: new URL(`${MARQUEE_INTERNAL}/api/v1/library`),
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ items: batch })
		});
		if (!isBatchResult(answer.body))
			throw new MarqueeError(answer.status, 'Marquee answered without a batch result');

		total.applied += answer.body.applied;
		total.unchanged += answer.body.unchanged;
		total.failed.push(...answer.body.failed);
	}

	return total;
}

/** Expands commands whose episode list exceeds `EPISODES_MAX` into receiver-sized items. */
export function splitCommands(items: readonly LibraryCommand[]): LibraryCommand[] {
	return items.flatMap(byEpisodes);
}

/** One item per 500 episodes: the receiver refuses a command that names more, and applies nothing. */
function byEpisodes(command: LibraryCommand): LibraryCommand[] {
	const episodes = command.episodes ?? [];
	if (episodes.length <= EPISODES_MAX) return [command];

	return chunk(episodes, EPISODES_MAX).map((part) => ({ ...command, episodes: part }));
}

function chunk<T>(list: T[], size: number): T[][] {
	const parts: T[][] = [];
	for (let index = 0; index < list.length; index += size)
		parts.push(list.slice(index, index + size));
	return parts;
}

/** A page of entries as the endpoint states it. Checked before use: a wire body is not a type. */
function isPage(body: unknown): body is { entries: LibraryEntry[]; nextCursor: string | null } {
	const page = body as { entries?: unknown; nextCursor?: unknown } | null;
	return (
		Array.isArray(page?.entries) &&
		(page?.nextCursor === null || typeof page?.nextCursor === 'string')
	);
}

function isBatchResult(body: unknown): body is LibraryBatchResult {
	const result = body as Partial<LibraryBatchResult> | null;
	return (
		typeof result?.applied === 'number' &&
		typeof result?.unchanged === 'number' &&
		Array.isArray(result?.failed)
	);
}

/** Header map rather than `RequestInit['headers']`, so spreading it cannot drop a `Headers` entry. */
type Call = { url: URL; method: string; headers?: Record<string, string>; body?: string };

/** The status travels with the body, so a shape the callers refuse carries the real one. */
type Answer = { status: number; body: unknown };

async function request(client: MarqueeClient, call: Call): Promise<Answer> {
	let response: Response;
	try {
		response = await client.fetcher.fetch(call.url, {
			method: call.method,
			body: call.body,
			// A redirect would carry the bearer wherever it points.
			redirect: 'manual',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers: { authorization: `Bearer ${client.token}`, ...call.headers }
		});
	} catch (error) {
		// No answer at all, so there is no status to carry: 0 is what a caller retries like a 5xx.
		throw new MarqueeError(
			0,
			`could not reach Marquee (${error instanceof Error ? error.name : 'unknown error'})`
		);
	}

	if (!response.ok) throw new MarqueeError(response.status, await refusal(response), response);

	const body = await response.json().catch(() => null);
	// A 200 that is not the envelope must not read as an empty library or a clean batch.
	if (body === null)
		throw new MarqueeError(
			response.status,
			`Marquee did not answer with JSON${trace(response)}`,
			response
		);
	return { status: response.status, body };
}

/**
 * `cf-ray` and `server` of an answer, as a parenthetical — the two headers that identify who answered,
 * and the only thing that tells a request blocked at the edge apart from a token Marquee rejected.
 */
export function trace(response: Response): string {
	const ray = response.headers.get('cf-ray');
	const server = response.headers.get('server');
	const seen = [ray && `cf-ray ${ray}`, server && `server ${server}`].filter(Boolean);

	return seen.length > 0 ? ` (${seen.join(', ')})` : '';
}

/**
 * A refusal as one line: the status, who answered it, and the body's own words — the `detail` of the
 * problem+json the API adds to a 400, or else the start of the body itself. Best effort and capped:
 * the request URL and the credentials stay out of it.
 */
async function refusal(response: Response): Promise<string> {
	const words = await refusalWords(response);
	return `Marquee answered ${response.status}${trace(response)}${words ? `: ${words}` : ''}`;
}

/**
 * The body's own words. A refusal with no `detail` is usually not ours at all — a block page is
 * HTML, and its first words are the only diagnosis there is.
 */
async function refusalWords(response: Response): Promise<string | null> {
	const body = await response.text().catch(() => '');
	const detail = detailOf(body);
	if (detail) return detail.slice(0, DETAIL_MAX);

	const excerpt = body.replace(/\s+/g, ' ').trim();
	return excerpt === '' ? null : excerpt.slice(0, BODY_MAX);
}

/** The `detail` of a problem+json body, when it is one. */
function detailOf(body: string): string | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}

	const detail = (parsed as { detail?: unknown } | null)?.detail;
	return typeof detail === 'string' && detail !== '' ? detail : null;
}
