import { describe, expect, it } from 'vitest';
import { createEvent, type EventEnvelope } from '#lib/sync/events.js';
import {
	WINDOW_EVENTS,
	WINDOW_MARGIN,
	WINDOW_MAX,
	trimWindow,
	windowEnd,
	windowGrowth,
	windowHolds,
	windowRange,
	type EventWindow
} from './window.js';

function events(count: number): EventEnvelope[] {
	return Array.from({ length: count }, (_, i) =>
		createEvent('tracking.added', `movie/${i}`, { status: 'watching' }, 'device', 1000 + i)
	);
}

/** A window as the page holds it: steps `[start, start + length)`. */
function windowAt(start: number, length: number): EventWindow {
	return { start, events: events(length) };
}

describe('windowRange', () => {
	it('centres on the step in the middle of a long log', () => {
		const { start, end } = windowRange(5000, 20_000);
		expect(end - start).toBe(WINDOW_EVENTS);
		expect(start).toBeLessThan(5000);
		expect(end).toBeGreaterThan(5000);
	});

	it('clamps to the first page at the start of the log', () => {
		const { start, end } = windowRange(0, 20_000);
		expect(start).toBe(0);
		expect(end).toBe(WINDOW_EVENTS);
		expect(windowRange(3, 20_000).start).toBe(0);
	});

	it('clamps to the last page at now', () => {
		const { start, end } = windowRange(20_000, 20_000);
		expect(end).toBe(20_000);
		expect(start).toBe(20_000 - WINDOW_EVENTS);
		expect(windowRange(19_990, 20_000).end).toBe(20_000);
	});

	it('clamps both edges when the log is shorter than a window', () => {
		expect(windowRange(0, 40)).toEqual({ start: 0, end: 40 });
		expect(windowRange(40, 40)).toEqual({ start: 0, end: 40 });
		expect(windowRange(20, 40)).toEqual({ start: 0, end: 40 });
	});

	it('is empty and harmless for an empty log', () => {
		expect(windowRange(0, 0)).toEqual({ start: 0, end: 0 });
		expect(windowRange(-10, 0)).toEqual({ start: 0, end: 0 });
	});
});

describe('windowHolds', () => {
	it('holds the steps of its own events and nothing else', () => {
		const win = windowAt(100, 10); // steps 101..110
		expect(windowHolds(win, 100)).toBe(false); // the tile at the start edge is before it
		expect(windowHolds(win, 101)).toBe(true);
		expect(windowHolds(win, 110)).toBe(true);
		expect(windowHolds(win, 111)).toBe(false);
		expect(windowEnd(win)).toBe(110);
	});
});

describe('windowGrowth', () => {
	it('reads forward once the pointer comes within the margin of the end', () => {
		const win = windowAt(0, WINDOW_EVENTS);
		expect(windowGrowth(win, 100, 20_000)).toBe(null);
		expect(windowGrowth(win, WINDOW_EVENTS - WINDOW_MARGIN + 1, 20_000)).toBe('forward');
	});

	it('reads back once it comes within the margin of the start', () => {
		const win = windowAt(5000, WINDOW_EVENTS);
		expect(windowGrowth(win, 5000 + WINDOW_MARGIN - 1, 20_000)).toBe('back');
		expect(windowGrowth(win, 5000 + WINDOW_MARGIN + 1, 20_000)).toBe(null);
	});

	it('never grows past either end of the log', () => {
		expect(windowGrowth(windowAt(0, 200), 0, 200)).toBe(null);
		expect(windowGrowth(windowAt(0, 300), 0, 300)).toBe(null);
		expect(windowGrowth({ start: 0, events: [] }, 0, 0)).toBe(null);
	});
});

describe('trimWindow', () => {
	it('leaves a window that is already small enough alone', () => {
		const win = windowAt(0, WINDOW_MAX);
		expect(trimWindow(win, 100)).toBe(win);
	});

	it('drops the side behind the pointer', () => {
		const win = windowAt(0, WINDOW_MAX + 1000);
		const trimmed = trimWindow(win, WINDOW_MAX + 900);
		expect(trimmed.start).toBe(1000);
		expect(trimmed.events).toHaveLength(WINDOW_MAX);
		expect(windowHolds(trimmed, WINDOW_MAX + 900)).toBe(true);
	});

	it('drops the side ahead of the pointer when it is walking back', () => {
		const win = windowAt(0, WINDOW_MAX + 1000);
		const trimmed = trimWindow(win, 100);
		expect(trimmed.start).toBe(0);
		expect(trimmed.events).toHaveLength(WINDOW_MAX);
		expect(windowHolds(trimmed, 100)).toBe(true);
	});
});
