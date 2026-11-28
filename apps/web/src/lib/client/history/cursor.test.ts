import { describe, expect, it } from 'vitest';
import { createEvent, type EventEnvelope } from '#lib/sync/events.js';
import { orderedLog, replayState, stateAtStep } from '#lib/sync/history.js';
import {
	CHECKPOINT_EVENTS,
	CHECKPOINT_LIMIT,
	checkpointFor,
	countTouched,
	createCursor,
	cursorAt,
	restoreCheckpoint,
	stash,
	stepBack,
	stepForward,
	type HistoryCursor
} from './cursor.js';

const DEVICE = '11111111-1111-1111-1111-111111111111';

/** Deterministic pseudo-random floats, so a failure is reproducible. */
function generator(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return state / 2147483648;
	};
}

function event(kind: number, mediaId: string, episode: number, clock: number): EventEnvelope {
	switch (kind) {
		case 0:
			return createEvent('tracking.added', mediaId, { status: 'watching' }, DEVICE, clock);
		case 1:
			return createEvent(
				'tracking.status_changed',
				mediaId,
				{ status: 'completed' },
				DEVICE,
				clock
			);
		case 2:
			return createEvent('tracking.favorite_toggled', mediaId, { favorite: true }, DEVICE, clock);
		case 3:
			return createEvent('tracking.rated', mediaId, { rating: 4 }, DEVICE, clock);
		case 4:
			return createEvent('tracking.removed', mediaId, {}, DEVICE, clock);
		case 5:
			return createEvent('episode.watched', mediaId, { season: 1, episode }, DEVICE, clock);
		case 6:
			return createEvent('episode.unwatched', mediaId, { season: 1, episode }, DEVICE, clock);
		default:
			return createEvent(
				'media.linked',
				mediaId,
				{ targetId: mediaId, provider: 'tmdb', externalId: '42' },
				DEVICE,
				clock
			);
	}
}

/** A log with every reversible event type, repeated titles, and ties in the same millisecond. */
function buildLog(length: number, seed = 7): EventEnvelope[] {
	const random = generator(seed);
	const events: EventEnvelope[] = [];
	let clock = 1_000_000;
	for (let i = 0; i < length; i += 1) {
		clock += Math.floor(random() * 3);
		const mediaId = `movie/${Math.floor(random() * 4)}`;
		events.push(event(Math.floor(random() * 8), mediaId, Math.floor(random() * 3), clock));
	}
	return orderedLog(events);
}

/** The page's movement, minus IndexedDB: held events forward, the journal back, else a checkpoint. */
function seek(cursor: HistoryCursor, log: readonly EventEnvelope[], target: number): void {
	if (target < cursor.step && cursor.step - target <= cursor.journal.length) {
		while (cursor.step > target) stepBack(cursor);
		return;
	}
	const base = checkpointFor(cursor, target);
	expect(restoreCheckpoint(cursor, base)).toBe(true);
	for (let at = base; at < target; at += 1) stepForward(cursor, log[at]);
}

function replay(log: readonly EventEnvelope[]): HistoryCursor {
	const cursor = createCursor();
	for (const each of log) stepForward(cursor, each);
	return cursor;
}

describe('the cursor', () => {
	it('matches a prefix replay at every step, walking forwards and back', () => {
		const log = buildLog(500);
		const cursor = createCursor();
		for (let step = 1; step <= log.length; step += 1) {
			stepForward(cursor, log[step - 1]);
			expect(replayState(cursor.replay)).toEqual(stateAtStep(log, step));
		}
		for (let step = log.length; step > 0; step -= 1) {
			expect(replayState(cursor.replay)).toEqual(stateAtStep(log, step));
			expect(stepBack(cursor)).toBe(true);
		}
		expect(replayState(cursor.replay)).toEqual(stateAtStep(log, 0));
		expect(cursor.step).toBe(0);
	});

	it('stops undoing once the journal is spent', () => {
		const log = buildLog(20);
		const cursor = replay(log);
		while (stepBack(cursor)) {
			// unwind it
		}
		expect(cursor.step).toBe(0);
		expect(stepBack(cursor)).toBe(false);
	});

	it('equals a prefix replay at random steps reached by jumps', () => {
		const log = buildLog(1200, 11);
		const random = generator(3);
		const cursor = createCursor();
		for (let jump = 0; jump < 12; jump += 1) {
			const target = Math.floor(random() * (log.length + 1));
			seek(cursor, log, target);
			expect(cursor.step).toBe(target);
			expect(replayState(cursor.replay)).toEqual(stateAtStep(log, target));
			stash(cursor);
		}
	});
});

describe('checkpoints', () => {
	it('picks the nearest cached step at or below the target', () => {
		const log = buildLog(1200);
		const cursor = createCursor();
		seek(cursor, log, 500);
		stash(cursor);
		seek(cursor, log, 1000);
		stash(cursor);

		expect(checkpointFor(cursor, 1200)).toBe(1000);
		expect(checkpointFor(cursor, 1000)).toBe(1000);
		expect(checkpointFor(cursor, 800)).toBe(500);
		expect(checkpointFor(cursor, 400)).toBe(0);
	});

	it('replays from a checkpoint to the same state as replaying the prefix', () => {
		const log = buildLog(900);
		const cursor = createCursor();
		seek(cursor, log, CHECKPOINT_EVENTS);
		stash(cursor);
		for (let target = CHECKPOINT_EVENTS; target <= log.length; target += 37) {
			seek(cursor, log, target);
			expect(replayState(cursor.replay)).toEqual(stateAtStep(log, target));
		}
	});

	it('keeps only the nearest few, and always keeps the empty start', () => {
		const log = buildLog(3000);
		const cursor = createCursor();
		for (const target of [500, 1000, 1500, 2000, 2500, 3000]) {
			seek(cursor, log, target);
			stash(cursor);
		}
		expect(cursor.checkpoints.size).toBeLessThanOrEqual(CHECKPOINT_LIMIT + 1);
		expect(cursor.checkpoints.has(0)).toBe(true);
		expect(cursor.checkpoints.has(3000)).toBe(true);
		expect(cursor.checkpoints.has(500)).toBe(false);
	});

	it('seeds at now, and cannot undo past the seed until it is warmed', () => {
		const log = buildLog(60);
		const fromStart = replay(log);
		const cursor = cursorAt(log.length, fromStart.replay);
		expect(replayState(cursor.replay)).toEqual(stateAtStep(log, log.length));
		expect(stepBack(cursor)).toBe(false);
	});
});

describe('countTouched', () => {
	it('counts the titles touched after a step', () => {
		const lastTouch = { 'movie/a': 5, 'movie/b': 2, 'movie/c': 9 };
		expect(countTouched(lastTouch, 0)).toBe(3);
		expect(countTouched(lastTouch, 2)).toBe(2);
		expect(countTouched(lastTouch, 5)).toBe(1);
		expect(countTouched(lastTouch, 9)).toBe(0);
		expect(countTouched({}, 0)).toBe(0);
	});
});
