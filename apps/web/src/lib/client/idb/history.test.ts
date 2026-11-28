import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createEvent, type EventEnvelope } from '#lib/sync/events.js';
import { replayState, stateAtStep } from '#lib/sync/history.js';
import { enqueueEvents } from './outbox';
import { applyEventsToIdb } from './state';
import { setActiveUser } from './db';
import {
	countEventsThrough,
	forEachEventInRange,
	getEvent,
	getEventCount,
	getEventPage,
	getEventWindow,
	getEventsForMedia,
	getNewestEventFor,
	getPresentReplay,
	stepOf
} from './history';

const DEVICE = '11111111-1111-1111-1111-111111111111';

/** The store is namespaced per user, so a fresh user is a fresh log for every test. */
function openLog(name: string): void {
	setActiveUser(`history-${name}`);
}

/** Events with ties in the same millisecond, so the `(clock, id)` tiebreak is exercised. */
function log(length: number): EventEnvelope[] {
	const events: EventEnvelope[] = [];
	for (let i = 0; i < length; i += 1) {
		const clock = 2000 + Math.floor(i / 3);
		const mediaId = `movie/${i % 3}`;
		events.push(
			i % 2 === 0
				? createEvent('tracking.added', mediaId, { status: 'watching' }, DEVICE, clock)
				: createEvent('episode.watched', mediaId, { season: 1, episode: i }, DEVICE, clock)
		);
	}
	return events;
}

/** The order the page replays in — the same one `stateAtStep` uses. */
function ordered(events: readonly EventEnvelope[]): EventEnvelope[] {
	return [...events].sort(
		(a, b) => a.clientCreatedAt - b.clientCreatedAt || a.id.localeCompare(b.id)
	);
}

async function seed(name: string, count: number): Promise<EventEnvelope[]> {
	openLog(name);
	const events = log(count);
	await enqueueEvents(events);
	await applyEventsToIdb(events);
	return ordered(events);
}

describe('ordered log reads', () => {
	it('pages by ordinal over same-millisecond ties without skipping or repeating', async () => {
		const sorted = await seed('pages', 30);
		expect(await getEventCount()).toBe(30);

		const seen: string[] = [];
		for (let at = 0; at < 30; at += 7) {
			for (const event of await getEventPage(at, 7)) seen.push(event.id);
		}
		expect(seen).toEqual(sorted.map((event) => event.id));
		expect(await getEventPage(30, 5)).toEqual([]);
	});

	it('finds an event and its step from either side', async () => {
		const sorted = await seed('ordinals', 12);
		expect(await getEvent(0)).toMatchObject({ id: sorted[0].id });
		expect(await getEvent(11)).toMatchObject({ id: sorted[11].id });
		expect(await getEvent(12)).toBeUndefined();
		for (const [at, event] of sorted.entries()) expect(await stepOf(event)).toBe(at + 1);
	});

	it('counts events through a timestamp, ties included', async () => {
		const sorted = await seed('counts', 9);
		expect(await countEventsThrough(sorted[0].clientCreatedAt - 1)).toBe(0);
		expect(await countEventsThrough(sorted[8].clientCreatedAt)).toBe(9);
		// Every event stamped at or before the tie shares a clock: a whole millisecond is counted.
		expect(await countEventsThrough(sorted[1].clientCreatedAt)).toBe(3);
	});

	it('windows around a step and clamps at both ends', async () => {
		const sorted = await seed('windows', 40);
		const start = await getEventWindow(0, 10);
		expect(start.start).toBe(0);
		expect(start.events[0].id).toBe(sorted[0].id);

		const now = await getEventWindow(40, 10);
		expect(now.start).toBe(30);
		expect(now.events.at(-1)?.id).toBe(sorted[39].id);

		const middle = await getEventWindow(20, 10);
		expect(middle.start).toBe(15);
		expect(middle.events[0].id).toBe(sorted[15].id);
	});

	it('holds a window of a fixed size, however big the log is', async () => {
		const sorted = await seed('resident', 4000);
		const win = await getEventWindow(sorted.length, 3000);
		expect(win.events).toHaveLength(3000);
		expect(win.start).toBe(1000);
		// Seeks clamp: the first page and the last page are the same size, never short.
		expect(await getEventWindow(0, 3000)).toMatchObject({ start: 0 });
		expect((await getEventWindow(0, 3000)).events).toHaveLength(3000);
	});

	it('replays a range in order, a page at a time', async () => {
		const sorted = await seed('ranges', 25);
		const walked: string[] = [];
		await forEachEventInRange(5, 20, (event, ordinal) => {
			expect(ordinal).toBe(walked.length + 5);
			walked.push(event.id);
		});
		expect(walked).toEqual(sorted.slice(5, 20).map((event) => event.id));
		walked.length = 0;
		await forEachEventInRange(20, 20, (event) => walked.push(event.id));
		expect(walked).toEqual([]);
	});
});

describe('one title through the index', () => {
	it('returns its events oldest first, and its newest one', async () => {
		const sorted = await seed('title', 20);
		const own = await getEventsForMedia('movie/1');
		expect(own).toHaveLength(sorted.filter((event) => event.entityId === 'movie/1').length);
		expect(own.map((event) => event.clientCreatedAt)).toEqual(
			[...own].map((event) => event.clientCreatedAt).sort((a, b) => a - b)
		);
		expect(await getNewestEventFor('movie/1')).toMatchObject({ id: own.at(-1)?.id });
		expect(await getNewestEventFor('movie/absent')).toBeUndefined();
	});
});

describe('the present', () => {
	it('rebuilds from the materialized stores to the same state as replaying the log', async () => {
		const sorted = await seed('present', 24);
		expect(replayState(await getPresentReplay())).toEqual(stateAtStep(sorted, sorted.length));
	});
});
