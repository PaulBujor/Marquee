/**
 * The rewind cursor: the library as it stood at one step of the log, moved by deltas.
 *
 * Stepping an event applies or undoes exactly that event — the log's tracking and watch changes are
 * reversible — so walking the tape costs one small map write per crossing instead of replaying the
 * prefix. A jump restores the nearest checkpoint and replays only the distance from it.
 *
 * The whole safety property is that the cursor's state equals a prefix replay of the log at the same
 * step; `cursor.test.ts` checks that against `stateAtStep` for a random walk.
 *
 * shortcut: checkpoints are dropped where the tape has been, not at every N events — a jump into a
 * stretch never visited replays from the nearest checkpoint below it. Raise `CHECKPOINT_LIMIT` or
 * stash on more paths if cold jumps ever show up in a profile.
 */
import {
	applyEvent,
	cloneReplay,
	emptyReplay,
	episodeWatchKey,
	type EpisodeEntry,
	type Replay,
	type TitleRow
} from '#lib/sync/history.js';
import type { EventEnvelope } from '#lib/sync/events.js';

/** A jump at least this long is worth caching on both ends of. */
export const CHECKPOINT_EVENTS = 500;

/** How many visited steps stay cached. Step 0 is always present and never counts. */
export const CHECKPOINT_LIMIT = 3;

/** How far back the cursor can step without a checkpoint, at most, in one go. */
export const JOURNAL_EVENTS = 5000;

/** One event's effect, kept so `stepBack` can reverse it without replaying anything. */
interface UndoRecord {
	mediaId: string;
	/** The title row as it was before the event; null when the title had no row. */
	row: TitleRow | null;
	/** Set when the event touched one episode, with that episode's prior entry (or null). */
	episode: { key: string; entry: EpisodeEntry | null } | null;
}

export interface HistoryCursor {
	/** The step the replay stands at: `0` before the first event, `count` at now. */
	step: number;
	/** The projection at `step`. */
	replay: Replay;
	/** Undo records for events `(step - journal.length, step]`, newest last. */
	journal: (UndoRecord | null)[];
	/** Replay states cached at visited steps, keyed by step. */
	checkpoints: Map<number, Replay>;
}

/** A cursor at the start of an empty log. */
export function createCursor(): HistoryCursor {
	return {
		step: 0,
		replay: emptyReplay(),
		journal: [],
		checkpoints: new Map([[0, emptyReplay()]])
	};
}

/** A cursor already projected at `step` — the page seeds it with the present it read from the stores. */
export function cursorAt(step: number, replay: Replay): HistoryCursor {
	const cursor: HistoryCursor = {
		step,
		replay,
		journal: [],
		checkpoints: new Map([[0, emptyReplay()]])
	};
	stash(cursor);
	return cursor;
}

function capture(replay: Replay, event: EventEnvelope): UndoRecord | null {
	if (event.type.startsWith('media.')) return null;
	const row = replay.titles.get(event.entityId);
	const record: UndoRecord = {
		mediaId: event.entityId,
		row: row ? { ...row } : null,
		episode: null
	};
	if (event.type === 'episode.watched' || event.type === 'episode.unwatched') {
		const { season, episode } = event.payload as { season: number; episode: number };
		const key = episodeWatchKey(event.entityId, season, episode);
		// Entries are replaced, never mutated, so the nested coordinates can be shared with the copy.
		const entry = replay.episodes.get(key);
		record.episode = { key, entry: entry ? { ...entry } : null };
	}
	return record;
}

/**
 * Applies one event forward. `journal` off is for the load-time replay of the whole log, where only
 * the tail is worth being able to undo.
 */
export function stepForward(cursor: HistoryCursor, event: EventEnvelope, journal = true): void {
	if (journal) cursor.journal.push(capture(cursor.replay, event));
	applyEvent(cursor.replay, event);
	cursor.step += 1;
}

/** Reverses the last applied event. False when the journal can't reach further back. */
export function stepBack(cursor: HistoryCursor): boolean {
	if (cursor.journal.length === 0) return false;
	const record = cursor.journal.pop();
	if (record) {
		if (record.row) cursor.replay.titles.set(record.mediaId, record.row);
		else cursor.replay.titles.delete(record.mediaId);
		if (record.episode) {
			if (record.episode.entry) {
				cursor.replay.episodes.set(record.episode.key, record.episode.entry);
			} else {
				cursor.replay.episodes.delete(record.episode.key);
			}
		}
	}
	cursor.step -= 1;
	return true;
}

/** The nearest cached checkpoint at or below `target` — where a jump starts replaying from. */
export function checkpointFor(cursor: HistoryCursor, target: number): number {
	let best = 0;
	for (const step of cursor.checkpoints.keys()) {
		if (step <= target && step > best) best = step;
	}
	return best;
}

/** Puts the cursor on a cached checkpoint. False when that step isn't cached. */
export function restoreCheckpoint(cursor: HistoryCursor, step: number): boolean {
	const cached = cursor.checkpoints.get(step);
	if (!cached) return false;
	// The cache is shared between jumps, so the cursor projects on its own copy.
	cursor.replay = cloneReplay(cached);
	cursor.step = step;
	cursor.journal = [];
	return true;
}

/** Caches the cursor's state, so jumping back to this point replays nothing. */
export function stash(cursor: HistoryCursor): void {
	cursor.checkpoints.set(cursor.step, cloneReplay(cursor.replay));
	while (cursor.checkpoints.size > CHECKPOINT_LIMIT + 1) {
		let victim = 0;
		let furthest = -1;
		for (const step of cursor.checkpoints.keys()) {
			if (step === 0) continue;
			const distance = Math.abs(step - cursor.step);
			if (distance > furthest) {
				furthest = distance;
				victim = step;
			}
		}
		if (victim === 0) return;
		cursor.checkpoints.delete(victim);
	}
}

/**
 * How many titles the log touched after `step`. `lastTouch` is each title's last touched step, built
 * once from the log — the count then costs a scan of the titles, not of the tail.
 */
export function countTouched(lastTouch: Record<string, number>, step: number): number {
	let touched = 0;
	for (const mediaId in lastTouch) if (lastTouch[mediaId] > step) touched += 1;
	return touched;
}
