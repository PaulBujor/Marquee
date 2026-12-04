/**
 * The pure half of a handle's room: when its next pass runs, and what a pass records about itself.
 *
 * `HandleRoom` is the Durable Object around this — an alarm, a stored snapshot, a stored status —
 * and none of that runs outside workerd. Everything a room decides is here instead, so the
 * schedule is table-testable and the object itself only has to store and arm.
 */
import type { MediaType } from './addon';
import type { LibraryCommand } from './marquee';
import type { Conflict } from './reconcile';

/**
 * How far ahead a nudge asks for a pass. Long enough that a burst of Stremio events coalesces into
 * one pass, short enough that a user's change still lands while they are looking at the screen.
 */
export const NUDGE_MS = 30_000;

/** First retry after a failed pass. Doubles per consecutive failure, so a burst can't hammer. */
export const BACKOFF_BASE_MS = 60_000;

/** Backoff ceiling: a handle that keeps failing is still tried a few times a day, not once a week. */
export const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;

/**
 * How long after a pass the alarm re-arms, and how often a handle with nothing owed is looked at.
 *
 * Outbound work has no event to rely on, so a room has to ask; the question it asks is Marquee's
 * event watermark, which costs one small read. That is what lets the interval be minutes rather than
 * the day a full reconcile would have to cost — a change made in Marquee is picked up a probe later.
 */
export const PROBE_INTERVAL_MS = 2 * 60 * 1000;

/** Grows from `BACKOFF_BASE_MS` while runs keep failing, then falls back to the probe interval. */
export function rearmDelayMs(consecutiveFailures: number): number {
	if (consecutiveFailures <= 0) return PROBE_INTERVAL_MS;

	// 2 ** 1000 is Infinity, and `Math.min` sends that to the ceiling rather than past it.
	return Math.min(BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1), BACKOFF_MAX_MS);
}

/**
 * Whether an alarm owes a pass: a nudge always does (a change made in Stremio never moves Marquee's
 * own watermark), otherwise only when Marquee's sequence has moved since the last pass planned.
 * `planned` is absent on a handle that has never run one, which is a pass owed by definition.
 */
export function passOwed(forced: boolean, planned: number | undefined, sequence: number): boolean {
	return forced || planned !== sequence;
}

/**
 * The alarm a nudge asks for. An alarm already inside the window is kept rather than pushed out, so
 * a stream of events cannot postpone the pass forever; an alarm beyond it — the probe interval — is
 * pulled in, because a nudge is fresher news than the schedule. A timestamp in the past means the
 * pass is due now, and is kept as it is.
 */
export function coalescedAlarmAt(current: number | null, now: number): number {
	const latest = now + NUDGE_MS;

	return current !== null && current <= latest ? current : latest;
}

/**
 * The stored status record's shape. Bumped when a field changes meaning, not when one is added — and
 * 2 is the bump that made a zero-count record readable: a record written before it cannot say whether
 * the handle ran a pass that found nothing or refused to run at all.
 */
export const STATUS_VERSION = 2;

/** What one pass did, by outcome. A title in `conflicted` was deliberately not decided; see `reconcile`. */
export interface PassCounts {
	/** Every write the pass made: an item replaced, an item added, or a change told to Marquee. */
	applied: number;
	/** How many of `applied` were titles Stremio did not have, so an added item rather than a put. */
	created: number;
	conflicted: number;
	skipped: number;
}

/** A pass that did nothing — a handle with no work, or one whose pass had not got that far. */
export const ZERO_COUNTS: PassCounts = { applied: 0, created: 0, conflicted: 0, skipped: 0 };

/**
 * What a dry run would have written, capped: enough of the plan for a human to recognise it, never
 * the whole library. Present on a status only when that pass was a dry run.
 */
export interface PlanSample {
	/** Titles whose Stremio record would be replaced, with the field it would carry. */
	puts: { id: string; removed: boolean; watched: string }[];
	/**
	 * Titles that would be added to Stremio: what a dry run shows instead of a put, because there is no
	 * item to echo. The catalogue is what names and renders them, so only a title it carries is here.
	 */
	creates: { id: string; name: string; type: MediaType }[];
	/** The changes Marquee would be told about; the intent itself says what changes. */
	commands: LibraryCommand[];
	/**
	 * The titles the merge refused to decide, and why. The one list that explains a dry run's
	 * `conflicted` count — the other two only say what it would have written.
	 */
	conflicts: Conflict[];
}

/**
 * Why a pass did not run at all. A refusal is not a failure: nothing was attempted, so there is no
 * error and nothing to retry on a schedule — but a status that only carries counts and an error
 * cannot tell it apart from a healthy pass that found nothing to do.
 */
export type BlockReason = 'auth-failed';

/**
 * What the status page shows and the alarm schedule reads back: the last pass, what it did, the last
 * pass that applied anything, and how badly the passes have been going.
 */
export interface RoomStatus {
	version: number;
	lastRunAt: string | null;
	/**
	 * When Marquee was last asked whether anything had changed — a value that moves while nothing
	 * else does, so a quiet handle is visibly alive rather than indistinguishable from a dead one.
	 */
	lastProbeAt: string | null;
	lastAppliedAt: string | null;
	/** The last run's counts, or null for a handle that has never completed one. */
	lastCounts: PassCounts | null;
	/** What the last pass would have written. Non-null only for a dry run, so it marks one. */
	lastPlan: PlanSample | null;
	consecutiveFailures: number;
	lastError: string | null;
	/** Set when the pass refused to run, so an idle handle and a parked one cannot read alike. */
	blocked: BlockReason | null;
}

/**
 * Whatever storage hands back, as a complete status record — a handle that has never run one, or
 * whose record predates the current `version`, degrades to the defaults rather than to a partial
 * object the API would then describe wrongly. `version` is written but not read: the first change
 * that needs to migrate a record compares it.
 */
export function statusFrom(stored: unknown): RoomStatus {
	const value = (stored ?? {}) as Partial<Record<keyof RoomStatus, unknown>>;
	const text = (field: unknown): string | null => (typeof field === 'string' ? field : null);

	return {
		version: STATUS_VERSION,
		lastRunAt: text(value.lastRunAt),
		lastProbeAt: text(value.lastProbeAt),
		lastAppliedAt: text(value.lastAppliedAt),
		lastCounts: countsFrom(value.lastCounts),
		lastPlan: planFrom(value.lastPlan),
		consecutiveFailures:
			typeof value.consecutiveFailures === 'number' ? value.consecutiveFailures : 0,
		lastError: redactError(text(value.lastError)),
		// Absent on a record written before a block could be recorded, which is a handle that either
		// ran or had nothing to run: not blocked, by the only reading available.
		blocked: value.blocked === 'auth-failed' ? 'auth-failed' : null
	};
}

const MAX_ERROR_LENGTH = 200;

/**
 * The one field on the status route that is free text, so the one that could carry something it
 * should not. The route is handle-keyed — a capability that already authorises writes — so the bar
 * is not secrecy, it is not volunteering a credential or a full URL to a page that gets pasted into
 * bug reports.
 *
 * Redacted on the way in *and* on the way out, because a room that stored an unreadable error
 * before this rule existed must not keep serving it.
 */
export function redactError(error: string | null): string | null {
	if (error === null) return null;

	return error
		.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
		.replace(/\b(Bearer|Basic)\s+\S+/gi, '[credential]')
		.replace(/\b(?:mqr|sbr)_[A-Za-z0-9_-]+/g, '[token]')
		.replace(/"authKey"\s*:\s*"[^"]*"/gi, '"authKey":"[credential]"')
		.replace(/\bauthKey=\S+/gi, 'authKey=[credential]')
		.slice(0, MAX_ERROR_LENGTH);
}

/**
 * The status after a probe that found nothing to reconcile with. Only the probe time moves: no pass
 * ran, so `lastRunAt`, the counts and the failure record stay as the last real run left them — and
 * a stale error is not cleared by a read that proves nothing about the pass that failed.
 */
export function afterProbe(previous: RoomStatus, probedAt: string): RoomStatus {
	return { ...previous, version: STATUS_VERSION, lastProbeAt: probedAt };
}

/**
 * The status after one pass. A failure counts toward the backoff and keeps the last error, a
 * success resets both — so a room that recovers stops advertising the outage that ended.
 *
 * `plan` is the dry run's sample, which is also what marks the pass as one. `blocked` is why this pass
 * did not run: it clears the moment one does, so a re-paired handle stops advertising a refusal the
 * next pass has already disproved.
 */
export function afterRun(
	previous: RoomStatus,
	ranAt: string,
	error: string | null,
	counts: PassCounts,
	plan: PlanSample | null = null,
	blocked: BlockReason | null = null
): RoomStatus {
	return {
		...previous,
		version: STATUS_VERSION,
		lastRunAt: ranAt,
		// A pass that applied nothing is not a pass that applied something: the time is the last
		// write's, whichever pass made it. A dry run's counts are what it planned, so they say nothing
		// about a write having landed.
		lastAppliedAt: plan === null && counts.applied > 0 ? ranAt : previous.lastAppliedAt,
		lastCounts: counts,
		lastPlan: plan,
		consecutiveFailures: error === null ? 0 : previous.consecutiveFailures + 1,
		lastError: redactError(error),
		blocked
	};
}

/**
 * A stored dry-run sample, or null. Checked as far as "two lists" and no further: nothing decides
 * anything from it, and the status route is the only reader.
 */
function planFrom(stored: unknown): PlanSample | null {
	const value = (stored ?? {}) as Partial<Record<keyof PlanSample, unknown>>;

	if (!Array.isArray(value.puts) || !Array.isArray(value.commands)) return null;

	// A sample stored before conflicts or creates were recorded keeps the lists it does have and reports
	// none of the one it lacks: the counts beside it still say how many there were, and dropping the
	// sample would lose what it does explain.
	return {
		puts: value.puts as PlanSample['puts'],
		creates: Array.isArray(value.creates) ? (value.creates as PlanSample['creates']) : [],
		commands: value.commands as PlanSample['commands'],
		conflicts: Array.isArray(value.conflicts) ? (value.conflicts as PlanSample['conflicts']) : []
	};
}

/** A stored counts object, or null for a record written before there was one. */
function countsFrom(stored: unknown): PassCounts | null {
	const value = (stored ?? {}) as Partial<Record<keyof PassCounts, unknown>>;
	const count = (field: unknown): number | null =>
		typeof field === 'number' && Number.isFinite(field) && field >= 0 ? field : null;

	const applied = count(value.applied);
	const conflicted = count(value.conflicted);
	const skipped = count(value.skipped);
	// A record written before creates were counted made none of them, which is what zero says.
	const created = count(value.created) ?? 0;

	return applied === null || conflicted === null || skipped === null
		? null
		: { applied, created, conflicted, skipped };
}
