import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createEvent, type ServerEvent } from '#lib/sync/events.js';
import { openDb, setActiveUser } from '#lib/client/idb/db.js';
import {
	getEventCount,
	getHistoryBackfill,
	putPulledEvents,
	setCursor,
	setHistoryBackfill
} from '#lib/client/idb/index.js';
import type { SyncRequest, SyncResponse } from '#lib/sync/protocol.js';
import { BACKFILL_MAX_PAGES, backfillHistory, type BackfillProgress } from './backfill';
import { SyncError } from './sync';

const DEVICE = '11111111-1111-1111-1111-111111111111';

function pulled(entityId: string, sequence: number, clock: number): ServerEvent {
	return {
		...createEvent('tracking.added', entityId, { status: 'watching' }, DEVICE),
		userId: 'u1',
		sequence,
		serverReceivedAt: clock,
		clientCreatedAt: clock
	};
}

/** Pages served in order; a number answers with that HTTP status instead. */
function stub(responses: (SyncResponse | number)[]) {
	const requests: SyncRequest[] = [];
	let call = 0;
	const fetchFn = (async (_url: string, init: RequestInit) => {
		requests.push(JSON.parse(init.body as string) as SyncRequest);
		const body = responses[Math.min(call++, responses.length - 1)];
		if (typeof body === 'number') return new Response(null, { status: body });
		return new Response(JSON.stringify(body), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	}) as unknown as typeof fetch;
	return { fetchFn, requests };
}

describe('backfillHistory', () => {
	it('pages the server log from cursor 0 into the events store, oldest first', async () => {
		setActiveUser('backfill-pages');
		await setCursor(3);
		const progress: BackfillProgress[] = [];
		const { fetchFn, requests } = stub([
			{
				cursor: 2,
				events: [pulled('a', 1, 1000), pulled('b', 2, 1001)],
				applied: [],
				hasMore: true
			},
			{ cursor: 3, events: [pulled('c', 3, 1002)], applied: [], hasMore: false }
		]);

		const count = await backfillHistory({ fetchFn, onProgress: (p) => progress.push(p) });

		expect(count).toBe(3);
		expect(requests.map((r) => r.cursor)).toEqual([0, 2]);
		expect(requests.every((r) => r.events.length === 0)).toBe(true); // pull-only: never re-pushes

		const db = await openDb();
		const rows = await db.getAllFromIndex('events', 'by_time');
		expect(rows.map((row) => row.entityId)).toEqual(['a', 'b', 'c']);
		expect(rows.every((row) => row.synced === 1)).toBe(true);
		expect(progress).toEqual([
			{ loaded: 2, total: 3 },
			{ loaded: 3, total: 3 }
		]);
		expect(await getHistoryBackfill()).toEqual({ cursor: 3, done: true });
	});

	it('does not run again once the marker is done', async () => {
		setActiveUser('backfill-done');
		await setCursor(2);
		await backfillHistory({
			fetchFn: stub([
				{ cursor: 2, events: [pulled('a', 1, 1), pulled('b', 2, 2)], applied: [], hasMore: false }
			]).fetchFn
		});

		const second = stub([]);
		expect(await backfillHistory({ fetchFn: second.fetchFn })).toBe(0);
		expect(second.requests).toHaveLength(0);
	});

	it('stores each event once when a run is repeated', async () => {
		setActiveUser('backfill-dedupe');
		await setCursor(2);
		const page: SyncResponse = {
			cursor: 2,
			events: [pulled('a', 1, 1), pulled('b', 2, 2)],
			applied: [],
			hasMore: false
		};

		await backfillHistory({ fetchFn: stub([page]).fetchFn });
		await setHistoryBackfill({ cursor: 0, done: false }); // as if it had been interrupted
		await backfillHistory({ fetchFn: stub([page]).fetchFn });

		expect(await getEventCount()).toBe(2);
	});

	it('resumes from the marker instead of restarting', async () => {
		setActiveUser('backfill-resume');
		await setCursor(5);
		await setHistoryBackfill({ cursor: 3, done: false });
		const { fetchFn, requests } = stub([
			{ cursor: 5, events: [pulled('d', 4, 4), pulled('e', 5, 5)], applied: [], hasMore: false }
		]);

		await backfillHistory({ fetchFn });

		expect(requests[0].cursor).toBe(3);
		expect(await getEventCount()).toBe(2);
	});

	it('stops at the page ceiling with the marker left open', async () => {
		setActiveUser('backfill-ceiling');
		await setCursor(10_000);
		const pages = Array.from({ length: BACKFILL_MAX_PAGES + 5 }, (_, i): SyncResponse => {
			const sequence = i + 1;
			return {
				cursor: sequence,
				events: [pulled(`e${sequence}`, sequence, sequence)],
				applied: [],
				hasMore: true
			};
		});
		const { fetchFn, requests } = stub(pages);

		const count = await backfillHistory({ fetchFn });

		expect(requests).toHaveLength(BACKFILL_MAX_PAGES);
		expect(count).toBe(BACKFILL_MAX_PAGES);
		expect(await getHistoryBackfill()).toEqual({ cursor: BACKFILL_MAX_PAGES, done: false });
	});

	it('leaves the marker at the last stored page when a page fails', async () => {
		setActiveUser('backfill-failure');
		await setCursor(10);
		const { fetchFn } = stub([
			{ cursor: 2, events: [pulled('a', 1, 1), pulled('b', 2, 2)], applied: [], hasMore: true },
			500
		]);

		await expect(backfillHistory({ fetchFn })).rejects.toThrow(SyncError);

		expect(await getHistoryBackfill()).toEqual({ cursor: 2, done: false });
		expect(await getEventCount()).toBe(2);
	});

	it('pulls nothing when the log already holds the whole account', async () => {
		setActiveUser('backfill-complete');
		await setCursor(2);
		// A fresh install drains the log in its first sync, so the backfill has nothing to fetch.
		await putPulledEvents([pulled('a', 1, 1), pulled('b', 2, 2)]);
		const { fetchFn, requests } = stub([]);

		expect(await backfillHistory({ fetchFn })).toBe(0);
		expect(requests).toHaveLength(0);
		expect(await getHistoryBackfill()).toEqual({ cursor: 2, done: true });
	});
});
