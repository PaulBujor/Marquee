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
import type { PassCounts } from './pass-schedule';
import { planReconcile, type Snapshot, type StremioItem } from './reconcile';
import { type StremioClient, datastoreGet, datastoreMeta, datastorePut } from './stremio';

/**
 * Catalogue lookups per pass. One pass shares its invocation's ~50-subrequest budget with two
 * library reads, every Marquee page and the write batches — and orderings are cached per handle, so
 * this ceiling only costs a large library a pass or two, once.
 */
export const CATALOGUE_LOOKUPS_MAX = 20;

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
}

export interface PassResult {
	/** The agreement to record. Persist it only once this pass has returned. */
	snapshot: Snapshot;
	counts: PassCounts;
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
		// A series with no ordering is not cached: the merge reports it as a conflict instead, and
		// the next pass asks again rather than remembering a failure.
		if (keys) fetched.set(id, keys);
	}

	const plan = planReconcile({
		entries: adapted.titles,
		items,
		snapshot: input.snapshot,
		videoKeys: Object.fromEntries([...known, ...fetched])
	});

	await datastorePut(input.stremio, plan.puts);
	const commands = await applyCommands(input.marquee, plan.commands);

	// An ordering that no longer fits the field Stremio holds is the catalogue having grown: drop it
	// so the next pass looks it up again, instead of conflicting on it for ever.
	const stale = plan.conflicts
		.filter(({ reason }) => reason === 'unreadable-watched' || reason === 'no-video-keys')
		.map(({ id }) => id);

	await input.orderings.write(fetched);
	await input.orderings.drop(stale);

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
		counts: {
			applied: plan.puts.length + commands.applied,
			conflicted: plan.conflicts.length + commands.failed.length,
			skipped: adapted.skipped.noImdbId + adapted.skipped.noEpisodeState
		}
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
