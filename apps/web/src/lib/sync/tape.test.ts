import { describe, expect, it } from 'vitest';
import {
	FLING_DECAY,
	FLING_MAX_SPEED,
	FLING_REST_SPEED,
	TILE_SPEED_LIMIT,
	TILE_WIDTH,
	clampIndex,
	dayOf,
	flingRest,
	flingSpeed,
	flingTravel,
	offsetForIndex,
	settleIndex,
	tilesRenderable,
	visibleRange
} from './tape.js';

describe('index and offset', () => {
	it('draws one tile per event at a fixed width', () => {
		expect(offsetForIndex(0)).toBe(0);
		expect(offsetForIndex(7)).toBe(7 * TILE_WIDTH);
	});

	it('puts the selected tile centre on the pointer, at both ends too', () => {
		// The strip is drawn at `width / 2 - offsetForIndex(position) - TILE_WIDTH / 2`, so the tile
		// at `position` spans half a tile either side of the pointer — the line is on its centre.
		const width = 400;
		for (const position of [0, 1, 42, 2500]) {
			const left = width / 2 - offsetForIndex(position) - TILE_WIDTH / 2;
			expect(left + position * TILE_WIDTH + TILE_WIDTH / 2).toBeCloseTo(width / 2, 10);
		}
	});
});

describe('the ends', () => {
	it('clamps inside the log, so the tape cannot scroll past either end', () => {
		expect(clampIndex(-40, 500)).toBe(0);
		expect(clampIndex(900, 500)).toBe(500);
		expect(clampIndex(500, 500)).toBe(500);
	});

	it('settles on a whole event even when clamped', () => {
		expect(settleIndex(-0.6, 500)).toBe(0);
		expect(settleIndex(500.6, 500)).toBe(500);
		expect(settleIndex(12.4, 500)).toBe(12);
		expect(settleIndex(12.6, 500)).toBe(13);
	});

	it('keeps a mid-fling index inside the log at both ends', () => {
		expect(flingRest(1, -900, 500)).toBe(0);
		expect(flingRest(499, 900, 500)).toBe(500);
	});
});

describe('fling reach', () => {
	it('sweeps most of a log on a hard flick and nudges on a slow one', () => {
		// 200 events/second is a hard flick of a hand across a phone (~8,800 px/s at 44px a tile).
		expect(flingTravel(200)).toBeGreaterThanOrEqual(2000);
		expect(flingTravel(FLING_REST_SPEED)).toBeLessThan(50);
	});

	it('carries further the faster the fling, and never backwards', () => {
		expect(flingTravel(-200)).toBe(flingTravel(200));
		expect(flingTravel(300)).toBeGreaterThan(flingTravel(200));
		expect(flingRest(100, 300, 5000)).toBeGreaterThan(flingRest(100, 30, 5000));
	});

	it('caps the release speed, so one gesture cannot leap out of the log', () => {
		expect(flingTravel(10_000)).toBe(flingTravel(FLING_MAX_SPEED));
	});

	it('starts the glide at a speed whose decay covers exactly that reach', () => {
		const travel = flingTravel(200);
		let speedNow = flingSpeed(travel);
		let moved = 0;
		for (let frame = 0; frame < 600; frame += 1) {
			speedNow *= FLING_DECAY;
			moved += speedNow / 60;
		}
		expect(moved).toBeCloseTo(travel, 0);
	});
});

describe('tile rendering threshold', () => {
	it('renders real tiles at rest and placeholders above the limit', () => {
		expect(tilesRenderable(0)).toBe(true);
		expect(tilesRenderable(TILE_SPEED_LIMIT - 1)).toBe(true);
		expect(tilesRenderable(TILE_SPEED_LIMIT + 1)).toBe(false);
		expect(tilesRenderable(-TILE_SPEED_LIMIT - 1)).toBe(false);
	});
});

describe('visibleRange', () => {
	it('renders a fixed-size window, however long the log is', () => {
		const short = visibleRange(10, 400, 20);
		const long = visibleRange(10, 400, 20_000);
		expect(long.start).toBe(0);
		expect(short.end).toBe(20);
		expect(long.end - long.start).toBeLessThanOrEqual(60);
	});

	it('follows the pointer without growing', () => {
		const near = visibleRange(4000, 400, 20_000);
		const further = visibleRange(8000, 400, 20_000);
		expect(near.end - near.start).toBe(further.end - further.start);
		expect(further.start).toBeGreaterThan(near.start);
	});

	it('is empty for a log with no events', () => {
		expect(visibleRange(0, 400, 0)).toEqual({ start: 0, end: 0 });
	});
});

describe('dayOf', () => {
	it('spans the local calendar day the timestamp falls in', () => {
		const at = new Date(2026, 0, 15, 13, 30).getTime();
		const day = dayOf(at);
		expect(day.start).toBeLessThanOrEqual(at);
		expect(day.end).toBeGreaterThanOrEqual(at);
		// First and last millisecond of the local day, whatever the timezone.
		expect(new Date(day.start).getHours()).toBe(0);
		expect(new Date(day.start).getMinutes()).toBe(0);
		expect(new Date(day.end + 1).getHours()).toBe(0);
		expect(day.end - day.start + 1).toBeGreaterThanOrEqual(23 * 3_600_000);
	});

	it('separates consecutive days and labels each one', () => {
		const today = dayOf(new Date(2026, 0, 15, 23, 59).getTime());
		const yesterday = dayOf(new Date(2026, 0, 14, 0, 1).getTime());
		expect(yesterday.end).toBeLessThan(today.start);
		expect(today.start - yesterday.start).toBeGreaterThanOrEqual(23 * 3_600_000);
		expect(today.start - yesterday.start).toBeLessThanOrEqual(25 * 3_600_000);
		expect(yesterday.label).not.toBe(today.label);
	});

	it('points at the day a seek lands in, not at the timestamp', () => {
		const midnight = dayOf(new Date(2026, 0, 15, 0, 0).getTime());
		const last = dayOf(new Date(2026, 0, 15, 23, 59, 59, 999).getTime());
		expect(last.start).toBe(midnight.start);
		expect(last.end).toBe(midnight.end);
	});
});
