/**
 * One pass: read both sides, merge against the snapshot, write what changed, hand back the
 * agreement to record.
 *
 * Every upstream is a client passed in, so a pass runs without workerd and its caps are assertable;
 * `handle-room.ts` owns only the storage, the alarm and the KV record.
 */
import { adaptEntries } from './adapt';
import { type CinemetaClient, videoKeys } from './cinemeta';
import { type MarqueeClient, applyCommands, listLibrary } from './marquee';
import type { PassCounts, PlanSample } from './pass-schedule';
import { planReconcile, type ReconcilePlan, type Snapshot, type StremioItem } from './reconcile';
import { type StremioClient, datastoreGet, datastoreMeta, datastorePut } from './stremio';

/**
 * A pass shares one invocation's subrequest ceiling — 50 on the Free plan — between two account
 * calls, every Marquee page, the catalogue lookups and the write batches. It is one budget, so the
 * caps below are the terms of a single sum (2 + 20 pages + 10 lookups + 15 put chunks + 2 command
 * batches = 49), not five independent limits: going over it does not fail cleanly, it throws
 * part-way through the writes with some of them already applied.
 */

/**
 * Catalogue lookups per pass. Orderings are cached per handle, so this ceiling costs a large library
 * a pass or two; it is far below the cap that would spend the budget on Cinemeta alone.
 */
export const CATALOGUE_LOOKUPS_MAX = 10;

/**
 * Writes per pass (`datastorePut` items plus Marquee commands). A 50-item put chunk and a 500-item
 * command batch cost one subrequest each, so this is the term that must not be unbounded: a large
 * library's first pass writes every title at once. What it leaves over is planned again next pass.
 */
export const WRITES_MAX = 750;

/** How much of a dry run's plan the status carries: the first few of each, never the whole library. */
const PLAN_SAMPLE_MAX = 5;

/**
 * The same sample for `conflicts`, which is the count that needs explaining rather than a write to
 * recognise — but a pattern repeated across a whole library is one bug, so a handful names it.
 */
export const CONFLICT_SAMPLE_MAX = 10;

/** Where a pass keeps the series orderings it has already looked up. */
export interface OrderingStore {
	/** The orderings already known for these series ids. An id with no entry is looked up. */
	read(ids: string[]): Promise<Map<string, string[]>>;
	/** Orderings looked up this pass, kept for the next one. */
	write(orderings: Map<string, string[]>): Promise<void>;
	/** Orderings that did not fit Stremio's field any more, so they are looked up again next pass. */
	drop(ids: string[]): Promise<void>;
}

export interface PassInput {
	snapshot: Snapshot;
	orderings: OrderingStore;
	stremio: StremioClient;
	cinemeta: CinemetaClient;
	marquee: MarqueeClient;
	/** Compute the whole plan and apply none of it — how a deployment is observed before it writes. */
	dryRun?: boolean;
}

export interface PassResult {
	/**
	 * The agreement to record. Persist it only once this pass has returned. **Null on a dry run,** which
	 * agreed on nothing: recording that agreement would make the next real pass believe the writes it
	 * would have made had already been made, and skip them.
	 */
	snapshot: Snapshot | null;
	/**
	 * On a dry run, what it would have applied — capped, for the status route. `null` for a pass that
	 * wrote, which is why a non-null value is also the marker that this was a dry run.
	 */
	plan: PlanSample | null;
	counts: PassCounts;
	/** The plan hit `WRITES_MAX`: more is owed, so the next pass should follow on soon. */
	truncated: boolean;
}

export async function reconcilePass(input: PassInput): Promise<PassResult> {
	// The whole change index, `[[id, mtime], …]`: one entry per stored item.
	// shortcut: nothing acts on it yet — a pass reads the whole library, because the merge compares
	// state rather than events. It is the eventual delta channel: switch when a pass has to skip
	// titles to stay inside its subrequest budget (a library of hundreds of titles), where asking
	// only for the ids whose `mtime` moved is the difference between one read and five.
	await datastoreMeta(input.stremio, { all: true });

	const items = await datastoreGet(input.stremio);
	const adapted = adaptEntries(await listLibrary(input.marquee));

	const known = await input.orderings.read(seriesIds(items));
	const fetched = new Map<string, string[]>();
	for (const id of orderingsToFetch(items, known)) {
		const keys = await videoKeys(input.cinemeta, id);
		// A lookup that found nothing is remembered as an empty ordering rather than retried every
		// pass: Cinemeta does not carry every show, and a library with enough of them would spend the
		// whole per-pass ceiling on the same ids and never look up a new one. The merge reports those
		// as conflicts, so nothing is decided from the gap.
		fetched.set(id, keys ?? []);
	}

	const plan = planReconcile({
		entries: adapted.titles,
		items,
		snapshot: input.snapshot,
		videoKeys: Object.fromEntries([...known, ...fetched]),
		maxWrites: WRITES_MAX
	});

	if (input.dryRun) return dryRun(plan, adapted.skipped);

	await datastorePut(input.stremio, plan.puts);
	const commands = await applyCommands(input.marquee, plan.commands);

	// An ordering we already had that no longer fits the field Stremio holds is the catalogue having
	// grown, so it is looked up again once. One fetched this pass is not dropped: it is current, so
	// asking a second time gets the same answer and only spends the budget.
	// shortcut: a field that still does not fit a *fresh* ordering — Cinemeta no longer lists a video
	// Stremio counts — is looked up once every other pass, because nothing records that the look-up
	// already failed. It heals when Stremio rewrites the field itself; a terminal marker would need a
	// second storage key per series, and a stale one to know when to retry anyway.
	await input.orderings.write(fetched);
	await input.orderings.drop(plan.staleOrderings.filter((id) => known.has(id)));

	// A refusal is per title, so the rest of the batch still applied; the ids are what makes a
	// partial application visible instead of looking like a clean pass.
	if (commands.failed.length > 0)
		console.warn(
			`[pass] Marquee refused ${commands.failed.length} command(s): ${commands.failed
				.slice(0, 5)
				.map(({ id, code }) => `${id} ${code}`)
				.join(', ')}`
		);

	return {
		snapshot: plan.snapshot,
		plan: null,
		truncated: plan.truncated,
		counts: {
			applied: plan.puts.length + commands.applied,
			conflicted: plan.conflicts.length + commands.failed.length,
			skipped: adapted.skipped.noImdbId + adapted.skipped.noEpisodeState
		}
	};
}

/**
 * A plan nobody applied: the counts it planned, the sample of it, and no agreement to record. It
 * returns before the orderings are written too — a dry run reads, and leaves every key as it was.
 */
function dryRun(
	plan: ReconcilePlan,
	skipped: { noImdbId: number; noEpisodeState: number }
): PassResult {
	return {
		snapshot: null,
		plan: {
			puts: plan.puts.slice(0, PLAN_SAMPLE_MAX).map((item) => ({
				id: item._id,
				removed: item.removed,
				watched: item.state?.watched ?? ''
			})),
			commands: plan.commands.slice(0, PLAN_SAMPLE_MAX),
			conflicts: plan.conflicts.slice(0, CONFLICT_SAMPLE_MAX)
		},
		// What the same input applies once the switch is off, so the two are comparable by eye.
		counts: {
			applied: plan.puts.length + plan.commands.length,
			conflicted: plan.conflicts.length,
			skipped: skipped.noImdbId + skipped.noEpisodeState
		},
		truncated: plan.truncated
	};
}

/**
 * Series ids Stremio holds, in library order. Only a series needs an ordering: a movie's bitfield is
 * indexed by its own id, so one bit needs no catalogue.
 */
export function seriesIds(items: StremioItem[]): string[] {
	const series = items.filter((item) => item.type === 'series').map((item) => item._id);
	return [...new Set(series)];
}

/**
 * Which orderings to look up this pass: the series with none cached, capped. Beyond the cap the
 * merge reports `no-video-keys` and writes nothing for that title — never a guess — and the passes
 * after this one pick up where it stopped, because every ordering fetched here is kept.
 */
export function orderingsToFetch(
	items: StremioItem[],
	known: ReadonlyMap<string, string[]>,
	max = CATALOGUE_LOOKUPS_MAX
): string[] {
	return seriesIds(items)
		.filter((id) => !known.has(id))
		.slice(0, max);
}
