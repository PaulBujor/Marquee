/**
 * One Durable Object per handle (`idFromName(handle)`): the reconcile's home.
 *
 * The trigger is a nudge, not a payload. Outbound work needs Stremio's state, which only an API
 * call gets, so nothing in the inbound event can carry it — and a Queue cannot debounce or
 * partition per user (no per-key ordering, queue-wide concurrency). So a nudge sets an alarm and the
 * alarm runs one pass.
 *
 * The other direction has no event of any kind, so an alarm also *probes*: it reads Marquee's event
 * watermark, and runs a full pass only when that watermark has moved since the last one. Probing is
 * one small read where a pass is two account calls plus every library page, which is what makes the
 * interval minutes instead of a day — a change made in Marquee waits for a probe, not for Stremio to
 * nudge. Either way the alarm re-arms itself: the probe interval while healthy, backoff while failing.
 *
 * What a pass *does* lives in `pass.ts`, which takes its clients as arguments; what is here is what
 * needs workerd — the storage, the alarm, and the KV record the credentials come from.
 *
 * The alarm is armed twice: once before the run, so an invocation killed mid-pass still leaves one
 * behind, and once after it with the schedule the run earned.
 */
import { DurableObject } from 'cloudflare:workers';
import { markAuthFailed, readBridge, shortHandle, type BridgeRecord } from './bridges';
import { CINEMETA_API_URL, MISSES_VERSION, type MissesRecord, readMissesRecord } from './cinemeta';
import { type MarqueeClient, MarqueeError, isDeadToken, readSyncState } from './marquee';
import {
	type MissStore,
	type OrderingStore,
	type PassResult,
	type StremioIndexStore,
	reconcilePass
} from './pass';
import {
	BACKOFF_BASE_MS,
	NUDGE_MS,
	ZERO_COUNTS,
	afterProbe,
	afterRun,
	coalescedAlarmAt,
	passOwed,
	rearmDelayMs,
	statusFrom,
	type BlockReason
} from './pass-schedule';
import type { Snapshot } from './reconcile';
import {
	STREMIO_INDEX_VERSION,
	type StremioIndex,
	type StremioIndexRecord,
	readIndexRecord
} from './stremio-index';

const STATUS_KEY = 'status';
const SNAPSHOT_KEY = 'snapshot';

/** Stremio's side as the last pass read it: what a delta compares the meta index against. */
const STREMIO_INDEX_KEY = 'stremio-index';

/** The titles the catalogue has answered that it does not carry, so a create is not re-asked. */
const MISSES_KEY = 'catalogue-misses';

/** The watermark the last pass planned against, which is what makes a probe able to answer at all. */
const SEQUENCE_KEY = 'sequence';

/**
 * Set by anything that must make the next alarm run a pass whatever the watermark says: an inbound
 * nudge (Stremio changed under us, which never moves Marquee's sequence) and a pass that left work
 * owed. Cleared by the alarm that honours it.
 */
const FORCE_KEY = 'force-pass';

/** Bumped when the snapshot's shape changes, so a later pass can migrate it instead of guessing. */
const SNAPSHOT_VERSION = 1;

/** One storage key per series' ordering, so a big library is never one value near the size limit. */
const ORDERING_PREFIX = 'ordering:';

/** A multi-get takes at most this many keys, so a larger library is read in slices. */
const ORDERING_GET_MAX = 128;

const orderingKey = (id: string): string => `${ORDERING_PREFIX}${id}`;

interface SnapshotRecord {
	version: number;
	items: Snapshot;
}

/**
 * What one alarm did. A `probe` found Marquee's watermark unchanged and is the cheap path; `ran` is
 * a pass; `skipped` is a handle there was nothing to reconcile with at all.
 */
type AlarmOutcome =
	| { kind: 'probe'; result: null; blocked: null; probed: true }
	| { kind: 'ran'; result: PassResult; blocked: null; probed: true }
	| { kind: 'skipped'; result: null; blocked: BlockReason | null; probed: false };

export class HandleRoom extends DurableObject<Env> {
	/**
	 * The coalescing entry point. Idempotent inside the window: a second nudge finds the alarm
	 * already due and leaves it where it is, so a burst of events is still one pass.
	 */
	async nudge(): Promise<void> {
		// Durable, so the pass it asks for happens even if this alarm is the one that already fired:
		// a Stremio event is fresher news than any watermark, and the probe would read Marquee and find
		// nothing (a change made in Stremio never moves Marquee's sequence).
		await this.ctx.storage.put(FORCE_KEY, true);

		const alarmAt = coalescedAlarmAt(await this.ctx.storage.getAlarm(), Date.now());
		await this.ctx.storage.setAlarm(alarmAt);
	}

	async alarm(): Promise<void> {
		// Armed before the run, not only after it: firing consumes the alarm, so an invocation killed
		// mid-run — CPU or wall limit, a deploy, an eviction — would leave a handle with no alarm at all,
		// and nothing else would ever re-arm it. The normal path below replaces this with the schedule
		// it actually wants.
		const safetyNetAt = Date.now() + BACKOFF_BASE_MS;
		await this.ctx.storage.setAlarm(safetyNetAt);

		const previous = statusFrom(await this.ctx.storage.get<unknown>(STATUS_KEY));
		const forced = (await this.ctx.storage.get<boolean>(FORCE_KEY)) === true;
		if (forced) await this.ctx.storage.delete(FORCE_KEY);

		let outcome: AlarmOutcome = { kind: 'skipped', result: null, blocked: null, probed: false };
		let error: string | null = null;

		try {
			outcome = await this.run(forced);
		} catch (thrown) {
			error = thrown instanceof Error ? thrown.message : String(thrown);
		}

		const counts = outcome.result?.counts ?? ZERO_COUNTS;
		const plan = outcome.result?.plan ?? null;
		const ranAt = new Date().toISOString();
		// A probe that answered is recorded even on the alarm that then ran a pass: it is the field that
		// says a quiet handle is being looked at, rather than one whose alarm never fired again.
		const probed = outcome.probed ? afterProbe(previous, ranAt) : previous;
		const status =
			outcome.kind === 'probe'
				? probed
				: afterRun(probed, ranAt, error, counts, plan, outcome.blocked);
		await this.ctx.storage.put(STATUS_KEY, status);

		// A truncated plan is work still owed, so it is followed on inside the nudge window — and forced,
		// because the next alarm would otherwise probe an unchanged Marquee and never drain it. Not for a
		// dry run, whose plan never drains: following on would re-plan the same truncation for ever.
		const owed = outcome.result?.truncated === true && plan === null;
		if (owed) await this.ctx.storage.put(FORCE_KEY, true);

		const delay = owed ? NUDGE_MS : rearmDelayMs(status.consecutiveFailures);
		// A pending alarm earlier than the safety net is a nudge that arrived while the run was
		// happening — the echo of the very change that prompted it — and that is fresher news than this
		// schedule. Pushing it out would leave the user's own change waiting for a probe.
		const pending = await this.ctx.storage.getAlarm();
		if (pending === null || pending >= safetyNetAt)
			await this.ctx.storage.setAlarm(Date.now() + delay);

		const where = shortHandle(this.ctx.id.name ?? '');
		if (error)
			console.error(
				`[room] ${where} run failed (${status.consecutiveFailures} in a row): ${error}`
			);
		else if (outcome.kind === 'skipped')
			console.log(
				`[room] ${where} pass skipped: ${
					outcome.blocked === 'auth-failed'
						? 'Marquee rejected the token'
						: 'nothing to reconcile with'
				}`
			);
		else if (outcome.kind === 'ran')
			console.log(
				`[room] ${where} ${plan ? 'dry run' : 'pass'}: ${counts.applied} ${
					plan ? 'would be applied' : 'applied'
				}, ${counts.conflicted} conflicted, ${counts.skipped} skipped`
			);
		// A probe that found nothing logs nothing: it is the case every couple of minutes for a settled
		// handle, and `lastProbeAt` on the status route is where its liveness shows instead.
	}

	/** The status route the (not yet built) status page calls through the binding, not publicly. */
	async fetch(request: Request): Promise<Response> {
		if (new URL(request.url).pathname !== '/status')
			return new Response('Not found', { status: 404 });

		return Response.json(statusFrom(await this.ctx.storage.get<unknown>(STATUS_KEY)));
	}

	/**
	 * One alarm's work, and the only part of it that needs workerd: the handle from the id, the
	 * credentials from KV, the probe that answers whether a pass is owed, and the pass itself.
	 *
	 * A handle there is nothing to reconcile with is a skip — never a pass that found nothing to do —
	 * and a `blocked` reason when the skip is a refusal rather than an idle handle.
	 */
	private async run(forced: boolean): Promise<AlarmOutcome> {
		const handle = this.ctx.id.name;
		const bridge = handle ? await readBridge(this.env.BRIDGES, handle) : null;
		// Unpaired, or Marquee already rejected this bridge's token: there is nothing to read, and a
		// pass would fail the same way. A re-pair writes a fresh record and nudges the room, so the
		// refusal is one step from recovery — but the skip has to say which case it was, because a
		// zero-count status on its own reads as a healthy handle with nothing to do.
		if (!handle || !bridge) return { kind: 'skipped', result: null, blocked: null, probed: false };
		if (bridge.authFailedAt)
			return { kind: 'skipped', result: null, blocked: 'auth-failed', probed: false };

		const marquee: MarqueeClient = { fetcher: this.env.MARQUEE, token: bridge.marqueeToken };

		try {
			const sequence = await readSyncState(marquee);

			// The cheap path: nothing on Marquee's side has moved since the last pass, so a pass would
			// find nothing and neither the library nor Stremio is read. A nudge skips even this — a change
			// made in Stremio is a stronger signal than a watermark, which it never moves.
			const planned = await this.ctx.storage.get<number>(SEQUENCE_KEY);
			if (!passOwed(forced, planned, sequence))
				return { kind: 'probe', result: null, blocked: null, probed: true };

			const result = await this.reconcile(bridge);
			// Recorded only for a pass that returned: one that threw must leave the watermark where it was,
			// or the change it failed to apply would read as settled until Marquee's next write.
			await this.ctx.storage.put(SEQUENCE_KEY, sequence);

			return { kind: 'ran', result, blocked: null, probed: true };
		} catch (thrown) {
			// The one failure with a decision in it: a rejected token never heals by being retried, so
			// it is recorded for the configure page to show. Only a 401 — the answer our own auth gives
			// — is that; a 403 comes from in front of the Worker, so it is a transient outage and rides
			// the alarm's backoff like any other failure. The probe answers 401 the same way, so it is
			// classified here rather than around the pass alone.
			if (thrown instanceof MarqueeError && isDeadToken(thrown.status))
				await markAuthFailed(this.env.BRIDGES, handle, bridge);
			throw thrown;
		}
	}

	/** One reconcile pass, and the agreement it earns: the whole of what a pass needs from workerd. */
	private async reconcile(bridge: BridgeRecord): Promise<PassResult> {
		const result = await reconcilePass({
			snapshot: await readSnapshot(this.ctx.storage),
			orderings: orderingStore(this.ctx.storage),
			misses: missStore(this.ctx.storage),
			stremioIndex: stremioIndexStore(this.ctx.storage),
			stremio: { stremioApi: this.env.STREMIO_API_URL, authKey: bridge.stremioAuthKey },
			cinemeta: { cinemetaApi: CINEMETA_API_URL },
			marquee: { fetcher: this.env.MARQUEE, token: bridge.marqueeToken },
			dryRun: this.env.DRY_RUN === '1'
		});

		// Recorded once the writes have gone out: a pass that threw records nothing, and the next one
		// re-plans from the previous agreement. A command Marquee refuses does not hold it back — the
		// merge sees Marquee behind it on the next pass and tries again. A dry run hands back no
		// agreement at all, so nothing is recorded for the writes it did not make.
		if (result.snapshot) await writeSnapshot(this.ctx.storage, result.snapshot);

		return result;
	}
}

/**
 * The agreement the merge was last able to reach; empty until a pass records one.
 *
 * shortcut: one storage value for the whole library, which a large and heavily-watched one can push
 * towards the per-value ceiling — and a `put` that throws leaves the agreement behind the writes
 * that already landed. Sharding it per title is the fix, exactly as the orderings below are; it
 * needs the current per-value limit confirmed first, because a snapshot written in pieces stops
 * being atomic.
 */
export async function readSnapshot(storage: DurableObjectStorage): Promise<Snapshot> {
	const record = await storage.get<SnapshotRecord>(SNAPSHOT_KEY);

	return record?.items ?? {};
}

export async function writeSnapshot(storage: DurableObjectStorage, items: Snapshot): Promise<void> {
	await storage.put(SNAPSHOT_KEY, { version: SNAPSHOT_VERSION, items } satisfies SnapshotRecord);
}

/**
 * The map a delta is computed against — a sibling of the snapshot, but written from what the pass
 * read rather than from what it agreed.
 *
 * shortcut: one value for the whole library, like the snapshot, so a large enough library approaches
 * the per-value ceiling; sharding it per item would make a pass a multi-get before it can decide
 * anything. Only a full pull (unparseable, or a version bump) ever rewrites all of it.
 */
function stremioIndexStore(storage: DurableObjectStorage): StremioIndexStore {
	return {
		async read() {
			return readIndexRecord(await storage.get<unknown>(STREMIO_INDEX_KEY));
		},
		async write(items: StremioIndex) {
			await storage.put(STREMIO_INDEX_KEY, {
				version: STREMIO_INDEX_VERSION,
				items
			} satisfies StremioIndexRecord);
		}
	};
}

/**
 * The catalogue misses this handle has recorded: the memory that makes a 404 cost one look-up ever.
 *
 * A value it cannot read answers empty, so the next pass asks again — this map is an optimisation,
 * and "I don't know what I asked" must never be why a pass refuses to run. `stremioIndexStore`
 * above answers `null` for the same kinds of damage and means the opposite (a full pull), because a
 * delta over a map with an entry nobody read records agreement for it, which is data loss.
 */
function missStore(storage: DurableObjectStorage): MissStore {
	return {
		async read() {
			return readMissesRecord(await storage.get<unknown>(MISSES_KEY)) ?? {};
		},
		async write(items) {
			await storage.put(MISSES_KEY, { version: MISSES_VERSION, items } satisfies MissesRecord);
		}
	};
}

/** The catalogue orderings this handle has already looked up, which is what bounds Cinemeta. */
function orderingStore(storage: DurableObjectStorage): OrderingStore {
	return {
		async read(ids) {
			const orderings = new Map<string, string[]>();

			for (let index = 0; index < ids.length; index += ORDERING_GET_MAX) {
				const keys = ids.slice(index, index + ORDERING_GET_MAX).map(orderingKey);
				const stored = await storage.get<string[]>(keys);
				for (const [key, ordering] of stored)
					orderings.set(key.slice(ORDERING_PREFIX.length), ordering);
			}

			return orderings;
		},

		async write(orderings) {
			await Promise.all([...orderings].map(([id, keys]) => storage.put(orderingKey(id), keys)));
		},

		async drop(ids) {
			if (ids.length > 0) await storage.delete(ids.map(orderingKey));
		}
	};
}
