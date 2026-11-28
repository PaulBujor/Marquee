/**
 * Ordered reads of the local event log — what the rewind page walks.
 *
 * The log's order is `(clientCreatedAt, id)` everywhere — that is the sync's last-writer-wins
 * tiebreak, so the tape's step numbering and a prefix replay agree exactly, whatever order events
 * arrived in. Reads are windowed or keyset: no caller ever pulls the whole log into memory.
 */
import { openDb } from './db';
import { toEnvelope } from './outbox';
import type { EventEnvelope } from '#lib/sync/events.js';
import { emptyReplay, type Replay } from '#lib/sync/history.js';
import { WINDOW_EVENTS, windowRange, type EventWindow } from '#lib/client/history/window.js';

/** A `by_time` key: the event's clock and, for the tiebreak, its id. */
type Key = [number, string];

const BY_TIME = 'by_time';
const BY_ENTITY = 'by_entity_time';

/** Any id sorts below this, so a range bound covers a whole millisecond. */
const MAX_ID = '\uffff';

/** Events per read of a bulk replay: one request, small enough to yield between frames. */
const REPLAY_PAGE = 2000;

/** Every event in the local log. This is the tape's length, not what happens to be loaded. */
export async function getEventCount(): Promise<number> {
	const db = await openDb();
	return db.count('events');
}

/** The ordered key of the event at 0-based `ordinal`, or undefined past the end of the log. */
async function keyAt(ordinal: number): Promise<Key | undefined> {
	const db = await openDb();
	let cursor = await db.transaction('events').store.index(BY_TIME).openCursor();
	if (cursor && ordinal > 0) cursor = await cursor.advance(ordinal);
	return cursor?.key;
}

/** `size` events from 0-based `ordinal`, oldest first — one request whatever the ordinal. */
export async function getEventPage(from: number, size: number): Promise<EventEnvelope[]> {
	if (size <= 0 || from < 0) return [];
	const db = await openDb();
	const key = from > 0 ? await keyAt(from) : undefined;
	if (from > 0 && !key) return [];
	const rows = await db.getAllFromIndex(
		'events',
		BY_TIME,
		key ? IDBKeyRange.lowerBound(key) : undefined,
		size
	);
	return rows.map(toEnvelope);
}

/** One event by 0-based ordinal. */
export async function getEvent(ordinal: number): Promise<EventEnvelope | undefined> {
	const [event] = await getEventPage(ordinal, 1);
	return event;
}

/** A window of events around `step`, clamped at both ends of the log. */
export async function getEventWindow(step: number, size = WINDOW_EVENTS): Promise<EventWindow> {
	const { start, end } = windowRange(step, await getEventCount(), size);
	return { start, events: await getEventPage(start, end - start) };
}

/** How many events are stamped at or before `ms` — the step a day chip seeks to. */
export async function countEventsThrough(ms: number): Promise<number> {
	const db = await openDb();
	return db.countFromIndex('events', BY_TIME, IDBKeyRange.upperBound([ms, MAX_ID]));
}

/** The step an event stands at: one past the events ordered before it. */
export async function stepOf(event: EventEnvelope): Promise<number> {
	const db = await openDb();
	const before = await db.countFromIndex(
		'events',
		BY_TIME,
		IDBKeyRange.upperBound([event.clientCreatedAt, event.id], true)
	);
	return before + 1;
}

/** Replays events `[from, to)` in order, a page at a time — flat in memory, whatever the range. */
export async function forEachEventInRange(
	from: number,
	to: number,
	visit: (event: EventEnvelope, ordinal: number) => void
): Promise<void> {
	let at = from;
	while (at < to) {
		const page = await getEventPage(at, Math.min(REPLAY_PAGE, to - at));
		if (page.length === 0) return;
		for (let i = 0; i < page.length; i += 1) visit(page[i], at + i);
		at += page.length;
	}
}

/** All of one title's events, oldest first — its undo diff replays just these, not the log. */
export async function getEventsForMedia(mediaId: string): Promise<EventEnvelope[]> {
	const db = await openDb();
	const rows = await db.getAllFromIndex('events', BY_ENTITY, mediaRange(mediaId));
	return rows.map(toEnvelope);
}

/** A title's newest event, or undefined when the log never mentions it. */
export async function getNewestEventFor(mediaId: string): Promise<EventEnvelope | undefined> {
	const db = await openDb();
	const cursor = await db
		.transaction('events')
		.store.index(BY_ENTITY)
		.openCursor(mediaRange(mediaId), 'prev');
	return cursor ? toEnvelope(cursor.value) : undefined;
}

function mediaRange(mediaId: string): IDBKeyRange {
	// A shorter array sorts before the same prefix with anything after it, so `[mediaId]` is the
	// first key the title can have and `[mediaId, MAX_ID]` the last.
	return IDBKeyRange.bound([mediaId], [mediaId, MAX_ID]);
}

/**
 * The state the log adds up to right now, rebuilt from the materialized stores rather than by
 * replaying the log. The client's projection applies the same per-field last-writer-wins clocks, so
 * the answer is identical and costs one read per store instead of one per event.
 */
export async function getPresentReplay(): Promise<Replay> {
	const db = await openDb();
	const [tracking, watches] = await Promise.all([
		db.getAll('tracking'),
		db.getAll('episodeWatches')
	]);
	const replay = emptyReplay();
	for (const row of tracking) {
		replay.titles.set(row.mediaId, {
			status: row.status,
			favorite: row.favorite,
			rating: row.rating,
			removed: row.removed,
			statusUpdatedAt: row.statusUpdatedAt,
			favoriteUpdatedAt: row.favoriteUpdatedAt,
			ratingUpdatedAt: row.ratingUpdatedAt,
			removedUpdatedAt: row.removedUpdatedAt
		});
	}
	for (const row of watches) {
		replay.episodes.set(row.id, {
			episode: { mediaId: row.mediaId, season: row.season, episode: row.episode },
			watched: row.watched,
			clock: row.updatedAt
		});
	}
	return replay;
}
