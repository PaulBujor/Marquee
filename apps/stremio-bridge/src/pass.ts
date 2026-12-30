/**
 * One pass: read both sides, merge against the snapshot, write what changed, hand back the
 * agreement to record.
 *
 * Every upstream is a client passed in, so a pass runs without workerd and its caps are assertable;
 * `handle-room.ts` owns only the storage, the alarm and the KV record.
 */
import { adaptEntries } from './adapt';
import {
	type CatalogueMisses,
	type CinemetaClient,
	type CinemetaMeta,
	freshMisses,
	metaOf
} from './cinemeta';
import {
	COMMAND_BATCH_MAX,
	type IntegrationActivityItem,
	type MarqueeClient,
	applyCommands,
	listLibraryWithPages,
	splitCommands
} from './marquee';
import type { PassCounts, PlanSample } from './pass-schedule';
import {
	planReconcile,
	type Conflict,
	type MarqueeTitle,
	type ReconcilePlan,
	type Snapshot,
	type StremioItem
} from './reconcile';
import {
	type LibraryItem,
	type MetaEntry,
	type StremioClient,
	datastoreGet,
	datastoreMeta,
	datastorePut
} from './stremio';
import { type StremioIndex, changedIds, stremioSide } from './stremio-index';
import { encode } from './watched-field';

/**
 * A pass shares one invocation's subrequest ceiling — 50 on the Free plan — between KV credential
 * reads/updates, the probe, every Marquee page, the catalogue lookups and the write batches. It is
 * one budget, so the pass tracks what it spent on reads and lookups and caps write batches to the
 * remaining subrequests instead of overflowing part-way through.
 */
const SUBREQUESTS_MAX = 50;
const KV_HEADROOM = 3;
const PROBE_SUBREQUESTS = 1;
const REPORT_SUBREQUESTS = 1;
const PUT_ITEMS_MAX = 50;
const META_CONCURRENCY = 4;

/**
 * Catalogue lookups per pass. Orderings are cached per handle, so this ceiling costs a large library
 * a pass or two; it is far below the cap that would spend the budget on Cinemeta alone.
 */
export const CATALOGUE_LOOKUPS_MAX = 10;

/**
 * Writes per pass (`datastorePut` items plus Marquee commands). Dynamically bounded further by
 * remaining subrequests when combined with large reads or command batches.
 */
export const WRITES_MAX = 700;

/** How much of a dry run's plan the status carries: the first few of each, never the whole library. */
const PLAN_SAMPLE_MAX = 5;

/**
 * The same sample for `conflicts`, which is the count that needs explaining rather than a write to
 * recognise — but a pattern repeated across a whole library is one bug, so a handful names it.
 */
export const CONFLICT_SAMPLE_MAX = 10;

export const REPORT_CONFLICTS_MAX = 20;
export const REPORT_ACTIVITY_MAX = 30;

/**
 * Stremio's side as the last pass read it: what a delta is computed against, and what the merge is
 * given for every item this pass did not fetch.
 */
export interface StremioIndexStore {
	/** The map the last pass recorded, or `null` when it cannot be trusted — a full pull. */
	read(): Promise<StremioIndex | null>;
	write(index: StremioIndex): Promise<void>;
}

/**
 * Where a pass keeps the titles the catalogue has answered that it does not carry, so a create is
 * not re-asked on every pass — a 404 is an answered question, the same lesson as the alias table,
 * and ten unaskable titles ahead of a real create used to spend the whole look-up ceiling for ever.
 *
 * Fails **open**, unlike `stremio-index`: a value it cannot read is "I don't know what I asked", so
 * it answers empty and the pass asks again. The two rules differ because of what the map feeds. A
 * miss is only ever an optimisation over asking — believing an id was asked costs one look-up. The
 * index is an input to a *decision*: a delta computed against a map with a missing entry records
 * agreement for an item nobody read, and that costs a user their watched bits. So that one fails
 * closed to a full pull, and this one fails open to asking.
 */
export interface MissStore {
	read(): Promise<CatalogueMisses>;
	/** The misses that still stand after this pass: new ones recorded, resolved or expired ones gone. */
	write(misses: CatalogueMisses): Promise<void>;
}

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
	misses: MissStore;
	stremioIndex: StremioIndexStore;
	stremio: StremioClient;
	cinemeta: CinemetaClient;
	marquee: MarqueeClient;
	/** Compute the whole plan and apply none of it — how a deployment is observed before it writes. */
	dryRun?: boolean;
	/** Already-fetched `datastoreMeta` and stored index from the caller's probe, avoiding a duplicate read. */
	prefetched?: {
		meta: MetaEntry[];
		index: StremioIndex | null;
	};
}

export interface ReportedConflict {
	id: string;
	reason: string;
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
	/**
	 * The plan hit a ceiling — `WRITES_MAX`, `CREATES_MAX`, or the look-ups a create needs: more is
	 * owed, so the next pass should follow on soon.
	 */
	truncated: boolean;
	/** Capped conflicts reported to Marquee's integrations hub. */
	conflicts: ReportedConflict[];
	/** Capped outbound writes and conflicts reported to Marquee's integrations hub. */
	activity: IntegrationActivityItem[];
	/** Post-write `[id, mtime]` entries for every item sent via `datastorePut` during this pass. */
	writtenMeta: MetaEntry[];
}

export async function reconcilePass(input: PassInput): Promise<PassResult> {
	const { entries, pages } = await listLibraryWithPages(input.marquee);
	const adapted = adaptEntries(entries);

	// The change index, `[[id, mtime], …]`: one entry per stored item. Compared with the map the last
	// pass recorded, it names the items that moved; the map itself supplies the rest of Stremio's side,
	// so a settled library costs one call where a pass used to read every title.
	const meta = input.prefetched ? input.prefetched.meta : await datastoreMeta(input.stremio);
	const previous = input.prefetched ? input.prefetched.index : await input.stremioIndex.read();
	const ids = previous === null ? null : changedIds(previous, meta, adapted.titles, input.snapshot);

	const items =
		ids === null
			? await datastoreGet(input.stremio)
			: ids.length > 0
				? await datastoreGet(input.stremio, { ids })
				: [];
	const readsCount = 1 + (ids === null || ids.length > 0 ? 1 : 0);
	const side = stremioSide(ids === null ? null : previous, meta, items);
	console.log(
		ids === null ? '[pass] read the whole library' : `[pass] read ${ids.length} changed item(s)`
	);

	const known = await input.orderings.read(seriesIds(side.items));
	const missingOrderings = seriesIds(side.items).filter((id) => !known.has(id));
	const toFetch = missingOrderings.slice(0, CATALOGUE_LOOKUPS_MAX);
	const deferredOrderingIds = new Set(missingOrderings.slice(CATALOGUE_LOOKUPS_MAX));
	const orderingsTruncated = deferredOrderingIds.size > 0;
	const fetched = await fetchOrderings(input.cinemeta, toFetch);

	const nowMs = Date.now();
	const nowIso = new Date(nowMs).toISOString();
	const previousMisses = await input.misses.read();
	const freshMissIds = freshMisses(previousMisses, nowMs);
	const activeTitleIds = new Set(
		adapted.titles.filter((title) => !title.removed).map((title) => title.id)
	);

	const plan = planReconcile({
		entries: adapted.titles,
		items: side.items,
		snapshot: input.snapshot,
		videoKeys: Object.fromEntries([...known, ...fetched]),
		freshMissIds,
		deferredOrderingIds,
		nowIso,
		maxWrites: WRITES_MAX
	});

	const spentOnReads =
		KV_HEADROOM + PROBE_SUBREQUESTS + REPORT_SUBREQUESTS + pages + readsCount + fetched.size;
	const remainingSubrequests = Math.max(0, SUBREQUESTS_MAX - spentOnReads);
	const reservedPutChunks =
		plan.creates.length === 0
			? Math.ceil(plan.puts.length / PUT_ITEMS_MAX)
			: Math.ceil(
					(plan.puts.length + Math.min(plan.creates.length, CATALOGUE_LOOKUPS_MAX)) / PUT_ITEMS_MAX
				);
	const maxCreateLookups = input.dryRun
		? Math.min(CATALOGUE_LOOKUPS_MAX - fetched.size, remainingSubrequests)
		: Math.min(
				CATALOGUE_LOOKUPS_MAX - fetched.size,
				Math.max(0, remainingSubrequests - reservedPutChunks)
			);

	const creates = await createItems(
		input.cinemeta,
		plan.creates,
		plan.conflicts,
		fetched,
		previousMisses,
		activeTitleIds,
		maxCreateLookups,
		nowMs,
		nowIso
	);

	// The map records what this pass *read*, not what it agreed, so it is recorded even by a dry run and
	// before the writes this pass may not finish: a pass that fails after this leaves the next one
	// re-reading only what moved since. It cannot make a later pass skip a write the way a recorded
	// agreement would, because a title Marquee has moved is still read by id.
	const indexChangedBeforePut = !indexesEqual(previous, side.index);
	if (input.dryRun) {
		if (indexChangedBeforePut) await input.stremioIndex.write(side.index);
		return dryRun(plan, creates, adapted.skipped, orderingsTruncated);
	}

	const writeSubrequests = Math.max(0, remainingSubrequests - creates.lookups);
	const { keptPuts, keptCreates, keptCommands, budgetTruncated } = fitWriteBudget(
		plan,
		creates.created,
		input.snapshot,
		writeSubrequests
	);

	const writtenItems = [...keptPuts, ...keptCreates.map(({ item }) => item)];
	if (indexChangedBeforePut) {
		// Persist pre-put index before writing in case `datastorePut` fails mid-batch, and so a
		// budget-truncated pass with zero writes still records what it read.
		await input.stremioIndex.write(side.index);
	}

	await datastorePut(input.stremio, writtenItems);
	const writtenMeta: MetaEntry[] = [];
	if (writtenItems.length > 0) {
		for (const item of writtenItems) {
			const mtime = Date.parse(item._mtime ?? '') || 0;
			writtenMeta.push([item._id, mtime]);
			side.index[item._id] = {
				mtime,
				type: item.type,
				removed: item.removed,
				temp: item.temp,
				watched: item.state?.watched ?? '',
				video_id: item.state?.video_id ?? '',
				timesWatched: item.state?.timesWatched ?? 0,
				flaggedWatched: item.state?.flaggedWatched ?? 0
			};
		}
		await input.stremioIndex.write(side.index);
	}

	const commands = await applyCommands(input.marquee, keptCommands);

	// Recorded only now: a create is an agreement once Stremio holds the item, and the plan deliberately
	// left it out so a create that never happened is planned again instead of being believed applied.
	for (const { item, watched } of keptCreates)
		plan.snapshot[item._id] = { removed: false, watched };

	// A command Marquee refused was never applied, so revert its snapshot entry back to what was
	// previously agreed (or remove it if none) so the next pass will re-evaluate it instead of
	// treating the failed change as settled.
	for (const { id } of commands.failed) restoreSnapshotEntry(plan.snapshot, input.snapshot, id);

	// An ordering we already had that no longer fits the field Stremio holds is the catalogue having
	// grown, so it is looked up again once. One fetched this pass is not dropped: it is current, so
	// asking a second time gets the same answer and only spends the budget.
	await input.orderings.write(fetched);
	const droppedOrderings = plan.staleOrderings.filter((id) => known.has(id));
	await input.orderings.drop(droppedOrderings);
	if (!missesEqual(previousMisses, creates.misses)) {
		await input.misses.write(creates.misses);
	}

	// A refusal is per title, so the rest of the batch still applied; the ids are what makes a
	// partial application visible instead of looking like a clean pass.
	if (commands.failed.length > 0)
		console.warn(
			`[pass] Marquee refused ${commands.failed.length} command(s): ${commands.failed
				.slice(0, 5)
				.map(({ id, code }) => `${id} ${code}`)
				.join(', ')}`
		);

	const retryableFailure = commands.failed.some(({ code }) => code === 'upstream_unavailable');
	const allConflicts: ReportedConflict[] = [
		...plan.conflicts,
		...commands.failed.map(({ id, code }) => ({ id, reason: code }))
	];
	const reportedConflicts = allConflicts.slice(0, REPORT_CONFLICTS_MAX);
	const activity = buildActivity(keptCreates, keptPuts, allConflicts, nowIso);

	return {
		snapshot: plan.snapshot,
		plan: null,
		// A create or write the subrequest/look-up ceiling left over is work owed, exactly like `WRITES_MAX`.
		// A dropped stale ordering also needs a follow-up pass to refetch the updated catalogue list.
		truncated:
			plan.truncated ||
			creates.deferred > 0 ||
			orderingsTruncated ||
			budgetTruncated ||
			retryableFailure ||
			droppedOrderings.length > 0,
		counts: {
			applied: keptPuts.length + keptCreates.length + commands.applied,
			created: keptCreates.length,
			conflicted: plan.conflicts.length + commands.failed.length,
			skipped:
				adapted.skipped.noImdbId +
				adapted.skipped.noEpisodeState +
				plan.skippedMisses +
				creates.notOnPlatform
		},
		conflicts: reportedConflicts,
		activity,
		writtenMeta
	};
}

function buildActivity(
	created: CreatedItem[],
	puts: StremioItem[],
	conflicts: ReportedConflict[],
	occurredAt: string
): IntegrationActivityItem[] {
	const items: IntegrationActivityItem[] = [];

	for (const { item, watched } of created) {
		if (items.length >= REPORT_ACTIVITY_MAX) break;
		items.push({
			direction: 'out',
			action: 'created',
			externalId: item._id,
			title: item.name || null,
			detail: watched.length > 0 ? 'Added as watched' : 'Added to Stremio',
			occurredAt
		});
	}

	for (const item of puts) {
		if (items.length >= REPORT_ACTIVITY_MAX) break;
		const isMovieWatched =
			item.type === 'movie' &&
			((item.state?.timesWatched ?? 0) > 0 || (item.state?.flaggedWatched ?? 0) > 0);
		const title = 'name' in item && typeof item.name === 'string' && item.name ? item.name : null;
		items.push({
			direction: 'out',
			action: item.removed ? 'removed' : 'updated',
			externalId: item._id,
			title,
			detail: item.removed
				? 'Removed from Stremio'
				: isMovieWatched
					? 'Marked watched'
					: 'Synced watched state',
			occurredAt
		});
	}

	for (const conflict of conflicts) {
		if (items.length >= REPORT_ACTIVITY_MAX) break;
		items.push({
			direction: 'out',
			action: 'conflict',
			externalId: conflict.id,
			detail: conflict.reason,
			occurredAt
		});
	}

	return items;
}

/** One create, built: the title it came from, the item Stremio will hold, and the field's watched set. */
interface CreatedItem {
	title: MarqueeTitle;
	item: LibraryItem;
	watched: string[];
}

/** What the create half of a pass resolved, and what it could not. */
interface CreateOutcome {
	created: CreatedItem[];
	/** Titles Cinemeta does not carry, so Stremio cannot render them: skipped, never a conflict. */
	notOnPlatform: number;
	/** Creates the look-up ceiling left for a later pass. */
	deferred: number;
	/** Catalogue look-ups actually performed (spent subrequests). */
	lookups: number;
	/** The misses to record: the answers this pass got, plus the ones that still stand from before. */
	misses: CatalogueMisses;
}

/**
 * Builds the item for each create intent. The merge names the title and the watched set; everything a
 * library view renders comes from the catalogue, and one look-up per title spends the same per-pass
 * ceiling the orderings do — so a miss is remembered rather than re-asked, and what does not fit is
 * left for the next pass rather than guessed at.
 */
async function createItems(
	cinemeta: CinemetaClient,
	titles: MarqueeTitle[],
	conflicts: Conflict[],
	orderings: Map<string, string[]>,
	misses: CatalogueMisses,
	activeTitleIds: ReadonlySet<string>,
	maxLookups: number,
	nowMs: number,
	nowIso: string
): Promise<CreateOutcome> {
	const outcome: CreateOutcome = {
		created: [],
		notOnPlatform: 0,
		deferred: 0,
		lookups: 0,
		misses: {}
	};
	const fresh = freshMisses(misses, nowMs);
	// Preserve unexpired misses for all still-tracked titles (even past `CREATES_MAX`).
	for (const [id, miss] of Object.entries(misses)) {
		if (activeTitleIds.has(id) && fresh.has(id)) outcome.misses[id] = miss;
	}

	for (const title of titles) {
		const missed = misses[title.id];
		if (missed && fresh.has(title.id)) {
			outcome.notOnPlatform += 1;
			outcome.misses[title.id] = missed;
			continue;
		}

		if (outcome.lookups >= maxLookups) {
			outcome.deferred += 1;
			continue;
		}

		const type = title.type === 'movie' ? 'movie' : 'series';
		const lookup = await metaOf(cinemeta, type, title.id);
		outcome.lookups += 1;

		// An outage asked nothing, so nothing is recorded for it and the title is planned again next
		// pass. Thrown rather than merged around, so the room's alarm backs off a catalogue that is
		// failing instead of a pass that looks complete reporting work it never did.
		if (lookup.outcome === 'error') throw lookup.error;

		if (lookup.outcome === 'missing') {
			outcome.notOnPlatform += 1;
			outcome.misses[title.id] = { at: nowIso };
			continue;
		}

		delete outcome.misses[title.id];
		const meta = lookup.meta;

		// A movie's bitfield is indexed by its own id, so one bit needs no catalogue ordering.
		if (type === 'movie') {
			outcome.created.push(createItem(title, meta, [title.id], nowIso));
			continue;
		}

		// Never created with an empty bitfield: without the ordering, the watched set has nowhere to sit.
		// Remember as a miss so episodeless shows do not burn look-ups on every pass.
		if (meta.videos.length === 0) {
			conflicts.push({ id: title.id, reason: 'no-video-keys' });
			outcome.misses[title.id] = { at: nowIso };
			continue;
		}

		// Kept for the next pass as well, so a series added here never costs a second look-up.
		orderings.set(title.id, meta.videos);
		outcome.created.push(createItem(title, meta, meta.videos, nowIso));
	}

	return outcome;
}

/**
 * One item, complete enough for Stremio to render and to read back: a create is a `datastorePut` of a
 * whole item, so every field the merge would otherwise echo has to be supplied here instead.
 */
function createItem(
	title: MarqueeTitle,
	meta: CinemetaMeta,
	keys: string[],
	now: string
): CreatedItem {
	// An episode the catalogue does not list has no bit to sit on, so it is dropped rather than guessed
	// at — the same rule the merge applies to a union.
	const universe = new Set(keys);
	const watched = title.watched.filter((key) => universe.has(key));

	const isMovie = title.type === 'movie';
	const isWatched = watched.length > 0;
	const state = isMovie
		? {
				timeWatched: 0,
				timeOffset: 0,
				overallTimeWatched: 0,
				timesWatched: isWatched ? 1 : 0,
				flaggedWatched: isWatched ? 1 : 0,
				duration: 0,
				watched: '',
				video_id: title.id,
				...(isWatched ? { lastWatched: title.lastWatchedAt ?? now } : {})
			}
		: {
				timeWatched: 0,
				timeOffset: 0,
				overallTimeWatched: 0,
				timesWatched: 0,
				flaggedWatched: 0,
				duration: 0,
				watched: encode(keys, watched),
				video_id: keys[0] ?? title.id,
				...(isWatched && title.lastWatchedAt ? { lastWatched: title.lastWatchedAt } : {})
			};

	const item: LibraryItem = {
		_id: title.id,
		name: meta.name,
		type: isMovie ? 'movie' : 'series',
		removed: false,
		temp: false,
		_ctime: title.addedAt ?? now,
		_mtime: now,
		state
	};

	if (meta.poster) {
		item.poster = meta.poster;
		item.posterShape = 'poster';
	}

	return { title, item, watched };
}

/**
 * A plan nobody applied: the counts it planned, the sample of it, and no agreement to record. It
 * returns before the orderings and the misses are written too — a dry run writes nothing it decided
 * from, so it asks Cinemeta again on the next one, exactly as it does for an ordering.
 */
function dryRun(
	plan: ReconcilePlan,
	creates: CreateOutcome,
	skipped: { noImdbId: number; noEpisodeState: number },
	orderingsTruncated: boolean
): PassResult {
	return {
		snapshot: null,
		plan: {
			puts: plan.puts.slice(0, PLAN_SAMPLE_MAX).map((item) => ({
				id: item._id,
				removed: item.removed,
				watched: item.state?.watched ?? ''
			})),
			creates: creates.created.slice(0, PLAN_SAMPLE_MAX).map(({ item, title }) => ({
				id: item._id,
				name: item.name,
				type: title.type
			})),
			commands: plan.commands.slice(0, PLAN_SAMPLE_MAX),
			conflicts: plan.conflicts.slice(0, CONFLICT_SAMPLE_MAX)
		},
		// What the same input applies once the switch is off, so the two are comparable by eye.
		counts: {
			applied: plan.puts.length + creates.created.length + plan.commands.length,
			created: creates.created.length,
			conflicted: plan.conflicts.length,
			skipped:
				skipped.noImdbId + skipped.noEpisodeState + plan.skippedMisses + creates.notOnPlatform
		},
		truncated: plan.truncated || creates.deferred > 0 || orderingsTruncated,
		conflicts: plan.conflicts.slice(0, REPORT_CONFLICTS_MAX),
		activity: [],
		writtenMeta: []
	};
}

async function fetchOrderings(
	cinemeta: CinemetaClient,
	ids: string[]
): Promise<Map<string, string[]>> {
	const fetched = new Map<string, string[]>();
	if (ids.length === 0) return fetched;

	const results = new Array<string[]>(ids.length);
	let cursor = 0;

	const worker = async (): Promise<void> => {
		while (cursor < ids.length) {
			const index = cursor;
			cursor += 1;
			const id = ids[index] as string;
			const lookup = await metaOf(cinemeta, 'series', id);
			if (lookup.outcome === 'error') throw lookup.error;
			results[index] = lookup.outcome === 'found' ? lookup.meta.videos : [];
		}
	};

	await Promise.all(Array.from({ length: Math.min(META_CONCURRENCY, ids.length) }, () => worker()));

	ids.forEach((id, index) => fetched.set(id, results[index] as string[]));
	return fetched;
}

function fitWriteBudget(
	plan: ReconcilePlan,
	created: CreatedItem[],
	previousSnapshot: Snapshot,
	writeSubrequests: number
): {
	keptPuts: StremioItem[];
	keptCreates: CreatedItem[];
	keptCommands: typeof plan.commands;
	budgetTruncated: boolean;
} {
	const maxPutItems = writeSubrequests * PUT_ITEMS_MAX;
	const keptPuts = plan.puts.slice(0, maxPutItems);
	const droppedPuts = plan.puts.slice(maxPutItems);
	for (const item of droppedPuts) restoreSnapshotEntry(plan.snapshot, previousSnapshot, item._id);

	const remainingPutItems = Math.max(0, maxPutItems - keptPuts.length);
	const keptCreates = created.slice(0, remainingPutItems);
	const droppedCreates = created.slice(remainingPutItems);

	const putChunks =
		keptPuts.length + keptCreates.length > 0
			? Math.ceil((keptPuts.length + keptCreates.length) / PUT_ITEMS_MAX)
			: 0;
	const commandBudget = Math.max(0, writeSubrequests - putChunks) * COMMAND_BATCH_MAX;

	const keptCommands: typeof plan.commands = [];
	let expandedCount = 0;
	let droppedCommandCount = 0;
	for (const command of plan.commands) {
		const cost = splitCommands([command]).length;
		if (droppedCommandCount === 0 && expandedCount + cost <= commandBudget) {
			keptCommands.push(command);
			expandedCount += cost;
		} else {
			droppedCommandCount += 1;
			restoreSnapshotEntry(plan.snapshot, previousSnapshot, command.id);
		}
	}

	return {
		keptPuts,
		keptCreates,
		keptCommands,
		budgetTruncated: droppedPuts.length > 0 || droppedCreates.length > 0 || droppedCommandCount > 0
	};
}

function restoreSnapshotEntry(target: Snapshot, previous: Snapshot, id: string): void {
	const prior = previous[id];
	if (prior) target[id] = prior;
	else delete target[id];
}

function indexesEqual(a: StremioIndex | null, b: StremioIndex): boolean {
	if (a === null) return false;
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	return keysA.every((id) => {
		const left = a[id];
		const right = b[id];
		return (
			left !== undefined &&
			right !== undefined &&
			left.mtime === right.mtime &&
			left.type === right.type &&
			left.removed === right.removed &&
			left.temp === right.temp &&
			left.watched === right.watched &&
			left.video_id === right.video_id &&
			left.timesWatched === right.timesWatched &&
			left.flaggedWatched === right.flaggedWatched
		);
	});
}

function missesEqual(a: CatalogueMisses, b: CatalogueMisses): boolean {
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	return keysA.every((id) => a[id]?.at === b[id]?.at);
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
