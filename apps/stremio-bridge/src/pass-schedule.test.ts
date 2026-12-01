import { describe, expect, it } from 'vitest';
import {
	BACKOFF_BASE_MS,
	BACKOFF_MAX_MS,
	DAILY_FLOOR_MS,
	NUDGE_MS,
	STATUS_VERSION,
	ZERO_COUNTS,
	afterRun,
	coalescedAlarmAt,
	rearmDelayMs,
	statusFrom,
	type PlanSample,
	type RoomStatus
} from './pass-schedule';

const NOW = 1_800_000_000_000;

describe('rearmDelayMs', () => {
	it.each([
		[0, DAILY_FLOOR_MS],
		[1, BACKOFF_BASE_MS],
		[2, BACKOFF_BASE_MS * 2],
		[3, BACKOFF_BASE_MS * 4],
		[10, BACKOFF_MAX_MS],
		// The backoff is a ceiling, not a runaway: a handle failing for a year is still tried.
		[400, BACKOFF_MAX_MS]
	])('after %i consecutive failure(s) waits %ims', (failures, expected) => {
		expect(rearmDelayMs(failures)).toBe(expected);
	});

	// A stored record cannot go negative, but a defaulted field must not accidentally mean backoff.
	it('treats a negative count as a success', () => {
		expect(rearmDelayMs(-1)).toBe(DAILY_FLOOR_MS);
	});

	it('grows strictly until it reaches the ceiling', () => {
		for (let failures = 1; failures < 10; failures += 1)
			expect(rearmDelayMs(failures + 1)).toBeGreaterThan(rearmDelayMs(failures));
	});

	it('never exceeds the ceiling and never undercuts the base', () => {
		for (let failures = 1; failures < 1_000; failures += 1) {
			expect(rearmDelayMs(failures)).toBeGreaterThanOrEqual(BACKOFF_BASE_MS);
			expect(rearmDelayMs(failures)).toBeLessThanOrEqual(BACKOFF_MAX_MS);
		}
	});
});

describe('coalescedAlarmAt', () => {
	it.each([
		// No alarm yet: the nudge's own window.
		[null, NOW],
		// Already inside the window: kept, so a burst cannot postpone the pass past one window.
		[NOW + 1_000, NOW],
		[NOW + NUDGE_MS, NOW],
		// Beyond it — the daily floor — pulled in: the nudge is fresher news than the schedule.
		[NOW + NUDGE_MS + 1, NOW],
		[NOW + DAILY_FLOOR_MS, NOW],
		// Due now: kept as it is, so an overdue alarm runs instead of being pushed back.
		[NOW - 1, NOW]
	])('given an alarm at %s, now %i asks for %i', (current, now) => {
		const asked = coalescedAlarmAt(current, now);
		const expected = current !== null && current <= now + NUDGE_MS ? current : now + NUDGE_MS;

		expect(asked).toBe(expected);
	});

	// The idempotence that matters: the second nudge of a burst must not schedule another pass.
	it('is a fixed point, so nudging twice in the window schedules one pass', () => {
		const first = coalescedAlarmAt(null, NOW);
		const second = coalescedAlarmAt(first, NOW + 5_000);
		const third = coalescedAlarmAt(second, NOW + 20_000);

		expect(second).toBe(first);
		expect(third).toBe(first);
		expect(third).toBeLessThan(NOW + NUDGE_MS * 3);
	});
});

describe('statusFrom', () => {
	it('defaults a handle that has never run a pass', () => {
		expect(statusFrom(undefined)).toEqual({
			version: STATUS_VERSION,
			lastRunAt: null,
			lastAppliedAt: null,
			lastCounts: null,
			lastPlan: null,
			consecutiveFailures: 0,
			lastError: null,
			blocked: null
		});
	});

	it('keeps a complete record as it was stored', () => {
		const stored: RoomStatus = {
			version: STATUS_VERSION,
			lastRunAt: '2026-01-01T00:00:00ISO',
			lastAppliedAt: '2026-01-02T00:00:00ISO',
			lastCounts: { applied: 3, created: 1, conflicted: 1, skipped: 2 },
			lastPlan: {
				puts: [{ id: 'tt0133093', removed: false, watched: 'tt0133093:1:1w' }],
				creates: [{ id: 'tt0903747', name: 'Breaking Bad', type: 'show' }],
				commands: [{ type: 'movie', id: 'tt0133093', status: 'completed' }],
				conflicts: [{ id: 'tt0903747', reason: 'no-video-keys' }]
			},
			consecutiveFailures: 2,
			lastError: 'stremio said no',
			blocked: 'auth-failed'
		};

		expect(statusFrom(stored)).toEqual(stored);
	});

	// The field the status route reads to tell a parked handle from an idle one: absent on every record
	// written before it existed, and unknown in a record storage could have been hand-edited to hold.
	it.each([[undefined], ['auth-failed'], ['something-else'], [7]])(
		'reports %o as the block',
		(blocked) => {
			expect(statusFrom({ lastRunAt: 'old', blocked }).blocked).toBe(
				blocked === 'auth-failed' ? 'auth-failed' : null
			);
		}
	);

	// A sample stored before conflicts were recorded keeps the two lists it does have: the counts
	// beside it still say how many there were, so dropping the sample would lose more than it gained.
	it('keeps a sample stored without conflicts, and reports none', () => {
		const puts = [{ id: 'tt0133093', removed: false, watched: 'tt0133093:1:1w' }];
		const commands = [{ type: 'movie', id: 'tt0133093', status: 'completed' }];

		expect(statusFrom({ lastPlan: { puts, commands } }).lastPlan).toEqual({
			puts,
			creates: [],
			commands,
			conflicts: []
		});
	});

	// A counts object that is not three non-negative numbers is dropped whole, rather than shown as a
	// partial pass that never happened.
	it.each([
		[{ applied: 1 }],
		[{ applied: -1, conflicted: 0, skipped: 0 }],
		[{ applied: '1', conflicted: 0, skipped: 0 }],
		['counts']
	])('drops an unreadable counts object (%o)', (lastCounts) => {
		expect(statusFrom({ lastCounts }).lastCounts).toBeNull();
	});

	// Storage is not a trust boundary we control: whatever is in the key, the status page and the
	// schedule get a complete record rather than a half-filled one.
	it.each([
		[{ lastRunAt: 5, consecutiveFailures: 'many', lastError: { message: 'no' } }],
		[{}],
		[null],
		['status'],
		[{ version: 99 }],
		[{ lastPlan: { puts: 'not a list' } }]
	])('completes a record of the wrong shape (%o)', (stored) => {
		expect(statusFrom(stored)).toEqual({
			version: STATUS_VERSION,
			lastRunAt: null,
			lastAppliedAt: null,
			lastCounts: null,
			lastPlan: null,
			consecutiveFailures: 0,
			lastError: null,
			blocked: null
		});
	});
});

describe('afterRun', () => {
	const previous = statusFrom({ consecutiveFailures: 2, lastError: 'earlier', lastRunAt: 'old' });

	it('records a success and forgets the failures before it', () => {
		const counts = { applied: 2, created: 1, conflicted: 1, skipped: 3 };
		const status = afterRun(previous, 'now-ish', null, counts);

		expect(status).toEqual({
			version: STATUS_VERSION,
			lastRunAt: 'now-ish',
			lastAppliedAt: 'now-ish',
			lastCounts: counts,
			lastPlan: null,
			consecutiveFailures: 0,
			lastError: null,
			blocked: null
		});
	});

	// The skip that hid a parked handle: zero counts and no error looked exactly like a clean pass.
	it('records why a pass refused to run', () => {
		const skipped = afterRun(previous, 'now-ish', null, ZERO_COUNTS, null, 'auth-failed');
		const clean = afterRun(previous, 'now-ish', null, ZERO_COUNTS);

		expect(skipped.blocked).toBe('auth-failed');
		expect(skipped.consecutiveFailures).toBe(0);
		expect(clean).toMatchObject({ blocked: null, lastCounts: ZERO_COUNTS });
	});

	// Re-pairing clears the record's stamp, so the first pass after it must stop advertising the
	// refusal — otherwise the status keeps saying blocked after the bridge has proved otherwise.
	it('clears the block once a pass runs', () => {
		const parked = afterRun(previous, 'now-ish', null, ZERO_COUNTS, null, 'auth-failed');
		const ran = afterRun(parked, 'later', null, ZERO_COUNTS);

		expect(ran.blocked).toBeNull();
	});

	it('records a failure and counts it toward the next backoff', () => {
		const status = afterRun(previous, 'now-ish', 'stremio said no', ZERO_COUNTS);

		expect(status.consecutiveFailures).toBe(3);
		expect(status.lastError).toBe('stremio said no');
		expect(status.lastRunAt).toBe('now-ish');
	});

	// `lastAppliedAt` belongs to the pass that applied something, not to every pass.
	it('leaves the last applied time alone', () => {
		const applied = statusFrom({
			lastAppliedAt: 'yesterday',
			lastCounts: { applied: 1, conflicted: 0, skipped: 0 }
		});

		expect(afterRun(applied, 'now-ish', null, ZERO_COUNTS).lastAppliedAt).toBe('yesterday');
		expect(
			afterRun(applied, 'now-ish', 'boom', { applied: 1, created: 0, conflicted: 0, skipped: 0 })
				.lastAppliedAt
		).toBe('now-ish');
	});

	// A dry run's counts are what it planned, so they never move a timestamp that means "written".
	it('records a sample, and leaves the last applied time alone for it', () => {
		const plan: PlanSample = {
			puts: [{ id: 'tt0133093', removed: false, watched: 'tt0133093:1:1w' }],
			creates: [{ id: 'tt0903747', name: 'Breaking Bad', type: 'show' }],
			commands: [],
			conflicts: []
		};
		const status = afterRun(
			{ ...previous, lastAppliedAt: 'yesterday' },
			'now-ish',
			null,
			{ applied: 1, created: 0, conflicted: 0, skipped: 0 },
			plan
		);

		expect(status.lastPlan).toEqual(plan);
		expect(status.lastAppliedAt).toBe('yesterday');
	});
});
