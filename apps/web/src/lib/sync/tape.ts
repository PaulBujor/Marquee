/**
 * The tape's maths — pure and DOM-free, so the feel can be table-tested.
 *
 * One tile is always one event: the tape never decimates or skips. Range comes from motion (a fling
 * crosses hundreds of events a second) and from the pitch, so a log of thousands costs exactly the
 * same DOM as a log of twenty — `visibleRange` is the whole trick. The events behind those tiles
 * are held in a window that follows the pointer (see `history/window.ts`), so a tile outside it is
 * a placeholder rather than a cold read.
 */
/** One tile's width in px: the poster size the tape is read at, so there is one pitch. */
export const TILE_WIDTH = 44;

/** Above this speed (events/second) tiles become placeholders — nobody reads a fling. */
export const TILE_SPEED_LIMIT = 60;

/**
 * A flick's reach. With no zoom, range has to come from the gesture: travel grows with the square
 * of the release speed, so a nudge moves a handful of events and a hard flick sweeps the log.
 * `FLING_RESISTANCE` is events per (event/second)² — lower it to throw further.
 */
export const FLING_RESISTANCE = 20;

/** Above this, a release is a scrub rather than a flick; it's clamped so one gesture can't leap out. */
export const FLING_MAX_SPEED = 400;

/** Momentum decay per 60Hz frame, and the release speed below which nothing is thrown at all. */
export const FLING_DECAY = 0.9;
export const FLING_REST_SPEED = 25;

/**
 * An index is a position in `0..length`, where `length` is "now" (the newest end of the log) and `0`
 * is before the first event ever recorded.
 */
export function clampIndex(index: number, length: number): number {
	return Math.max(0, Math.min(length, index));
}

/** The event an index settles on. The tape always comes to rest on a whole event, never between. */
export function settleIndex(index: number, length: number): number {
	return Math.round(clampIndex(index, length));
}

/** The offset (in px) that puts `index` under the pointer. */
export function offsetForIndex(index: number): number {
	return index * TILE_WIDTH;
}

/** How far (in events) a flick released at `velocity` events/second carries. */
export function flingTravel(velocity: number): number {
	const speed = Math.min(Math.abs(velocity), FLING_MAX_SPEED);
	return (speed * speed) / FLING_RESISTANCE;
}

/**
 * Where a fling comes to rest. It never carries past either end of the log, so a hard flick into the
 * start of a young log lands on the first event rather than scrolling off it.
 */
export function flingRest(index: number, velocity: number, length: number): number {
	const travel = flingTravel(velocity) * Math.sign(velocity);
	return clampIndex(index + travel, length);
}

/**
 * The speed a glide starts at to cover `travel` events: each frame keeps `FLING_DECAY` of it after
 * one decay step, so the distance is the geometric series `v · dt · decay / (1 − decay)`.
 */
export function flingSpeed(travel: number): number {
	return (Math.abs(travel) * 60 * (1 - FLING_DECAY)) / FLING_DECAY;
}

/** Whether tiles say anything at this speed, or are placeholders. */
export function tilesRenderable(eventsPerSecond: number): boolean {
	return Math.abs(eventsPerSecond) < TILE_SPEED_LIMIT;
}

/**
 * The window of indices worth rendering: what the viewport covers either side of the pointer, plus
 * `overscan` tiles so a drag doesn't reveal an empty edge. Bounded by `length`, so the DOM is a
 * function of the viewport and the pitch — never of the log.
 */
export function visibleRange(
	index: number,
	width: number,
	length: number,
	overscan = 6
): { start: number; end: number } {
	if (!(width > 0) || !(length > 0)) return { start: 0, end: 0 };
	const span = Math.ceil(width / 2 / TILE_WIDTH) + overscan;
	return {
		start: Math.max(0, Math.floor(index) - span),
		end: Math.min(length, Math.ceil(index) + span)
	};
}

/** A jump chip: the step that stands at the end of a day, and the day's label. */
export interface DayAnchor {
	step: number;
	label: string;
}

/** Every chip carries the same date, so one formatter serves them all. */
const DAY_LABEL = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric' });

/**
 * The local calendar day a timestamp falls in: its first and last millisecond, and its chip label.
 * Chips seek by timestamp — the day's end is the count of events a chip jumps to — so the day is
 * the only thing the tape needs from a timestamp.
 */
export function dayOf(ms: number): { start: number; end: number; label: string } {
	const date = new Date(ms);
	const year = date.getFullYear();
	const month = date.getMonth();
	const day = date.getDate();
	return {
		start: new Date(year, month, day).getTime(),
		end: new Date(year, month, day + 1).getTime() - 1,
		label: DAY_LABEL.format(date)
	};
}
