/**
 * The slice of the event log the tape holds. The log itself is never loaded: the window is a few
 * thousand events around the cursor, grown a page at a time as the pointer nears an edge, so the
 * resident cost of rewinding is a function of the window and not of the log.
 *
 * Pure and DOM-free — the boundaries (first page, last page, both ends clamped) are table-tested in
 * `window.test.ts`.
 */
import type { EventEnvelope } from '#lib/sync/events.js';

/** Events held around the cursor on a seek. */
export const WINDOW_EVENTS = 3000;

/** Events read per growth. Small enough that the next page is never far behind the pointer. */
export const WINDOW_PAGE = 1000;

/** The most the tape keeps resident — a long browse drops the side it is moving away from. */
export const WINDOW_MAX = 6000;

/**
 * How close the pointer may come to an edge before the next page is read. This is the prefetch: a
 * page is already in hand by the time a drag reaches it, and at the widest pitch it's thousands of
 * pixels away.
 */
export const WINDOW_MARGIN = 400;

/** Steps `[start, start + events.length)` of the log, oldest first. */
export interface EventWindow {
	/** Step of the first held event; the tile for step `s` is `events[s - 1 - start]`. */
	start: number;
	events: readonly EventEnvelope[];
}

/** The step one past the last held event. */
export function windowEnd(win: EventWindow): number {
	return win.start + win.events.length;
}

/** Whether `step`'s event is held. */
export function windowHolds(win: EventWindow, step: number): boolean {
	return step > win.start && step <= windowEnd(win);
}

/**
 * The slice to read for a seek to `step` — centred on it, clamped at both ends of the log. The
 * clamp is what keeps the ends honest: a window at step 0 starts at 0 rather than at a negative
 * offset, and one at `count` ends at `count`, so the tape never shows a gap it could later fill.
 */
export function windowRange(
	step: number,
	count: number,
	size = WINDOW_EVENTS
): { start: number; end: number } {
	if (count <= 0 || size <= 0) return { start: 0, end: 0 };
	const start = Math.max(
		0,
		Math.min(count - Math.min(size, count), Math.round(step) - Math.floor(size / 2))
	);
	return { start, end: Math.min(count, start + size) };
}

/**
 * Which edge needs the next page for the pointer to stay `margin` events clear of it, or null when
 * it is comfortably inside (or the window already reaches the log's end on that side).
 */
export function windowGrowth(
	win: EventWindow,
	step: number,
	count: number,
	margin = WINDOW_MARGIN
): 'back' | 'forward' | null {
	const end = windowEnd(win);
	if (end === win.start) return count === 0 ? null : 'back';
	if (step - win.start < margin && win.start > 0) return 'back';
	if (end - step < margin && end < count) return 'forward';
	return null;
}

/**
 * Drops the far side once the window outgrows `max`, keeping the pointer and its approach inside —
 * so browsing across the whole log never accumulates it.
 */
export function trimWindow(win: EventWindow, step: number, max = WINDOW_MAX): EventWindow {
	const length = win.events.length;
	if (length <= max) return win;
	const drop = length - max;
	const keepStart = step - win.start >= length / 2;
	return keepStart
		? { start: win.start + drop, events: win.events.slice(drop) }
		: { start: win.start, events: win.events.slice(0, max) };
}
