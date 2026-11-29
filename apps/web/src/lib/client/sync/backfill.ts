import {
	getCursor,
	getDeviceId,
	getEventCount,
	getHistoryBackfill,
	putPulledEvents,
	setHistoryBackfill
} from '#lib/client/idb/index.js';
import { assertAuthed } from '#lib/client/session.js';
import { fetchWithTimeout } from '#lib/resilience.js';
import type { SyncRequest, SyncResponse } from '#lib/sync/protocol.js';
import { parseRetryAfter, SyncError } from './sync.js';

/**
 * Pages per run. A device that has synced for a long time has a log far bigger than one run should
 * hold the page for; the marker makes the next visit resume where this one stopped.
 */
export const BACKFILL_MAX_PAGES = 20;

const BACKFILL_TIMEOUT_MS = 30_000;

export interface BackfillProgress {
	/** Events the local log now holds, of {@link total}. */
	loaded: number;
	/** The account's high-water mark: the highest sequence the sync had pulled. */
	total: number;
}

export interface BackfillOptions {
	/** Injectable for tests. */
	fetchFn?: typeof fetch;
	/** Called after every stored page, so a caller can show how far along it is. */
	onProgress?: (progress: BackfillProgress) => void;
}

/**
 * Fills the local log with the account's server-side history, once.
 *
 * A device only ever stored the events it pulled *from its then-cursor onward*, so everything older
 * than that is missing from its log — the rewind page had almost nothing to walk for a long-standing
 * account. This pages `POST /api/sync` from cursor 0 and keeps every event it returns, which is
 * why it resumes from the marker rather than starting over.
 *
 * Resolves to the number of events pulled by this run; a run that a ceiling, a failure or the
 * marker cut short leaves the marker at its last stored page, so nothing is lost or repeated.
 */
export async function backfillHistory({
	fetchFn = fetch,
	onProgress
}: BackfillOptions = {}): Promise<number> {
	const marker = await getHistoryBackfill();
	if (marker?.done) return 0;

	// `cursor` is the account's highest sequence, so it bounds how many events exist — and 0 means
	// this device has not synced yet, so there is nothing to measure against: try again later.
	const total = await getCursor();
	if (total === 0) return 0;
	// A device that already holds the whole log (a fresh install drains it on its first sync) has
	// nothing to backfill; only ever ask for history that is actually missing.
	if (marker === undefined && (await getEventCount()) >= total) {
		await setHistoryBackfill({ cursor: total, done: true });
		return 0;
	}

	const deviceId = await getDeviceId();
	let from = marker?.cursor ?? 0;
	let pulled = 0;

	for (let page = 0; page < BACKFILL_MAX_PAGES; page += 1) {
		const body: SyncRequest = { deviceId, cursor: from, events: [] };
		const res = await fetchWithTimeout(
			'/api/sync',
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
				timeoutMs: BACKFILL_TIMEOUT_MS
			},
			fetchFn
		);
		if (!res.ok) {
			assertAuthed(res, 'history backfill');
			throw new SyncError(res.status, parseRetryAfter(res.headers.get('retry-after')));
		}

		const data = (await res.json()) as SyncResponse;
		if (data.events.length > 0) {
			await putPulledEvents(data.events);
			pulled += data.events.length;
			from = data.cursor;
		}
		// Written only once the page is stored: an interrupted or failed run re-reads that page
		// (the store is idempotent by event id) instead of skipping past it.
		const done = !data.hasMore || data.events.length === 0;
		await setHistoryBackfill({ cursor: from, done });
		onProgress?.({ loaded: Math.min(from, total), total });
		if (done) break;
	}

	return pulled;
}
