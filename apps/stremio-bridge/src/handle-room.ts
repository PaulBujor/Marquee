/**
 * One Durable Object per handle (`idFromName(handle)`): the reconcile's home.
 *
 * The trigger is a nudge, not a payload. Outbound work needs Stremio's state, which only an API
 * call gets, so nothing in the inbound event can carry it — and a Queue cannot debounce or
 * partition per user (no per-key ordering, queue-wide concurrency). So a nudge sets an alarm, the
 * alarm runs one pass, and the pass re-arms the alarm: backoff while failing, the daily floor
 * otherwise.
 *
 * What a pass *does* lives in `pass.ts`, which takes its clients as arguments; what is here is what
 * needs workerd — the storage, the alarm, and the KV record the credentials come from.
 *
 * The alarm is armed twice: once before the pass, so an invocation killed mid-pass still leaves one
 * behind, and once after it with the schedule the pass earned.
 */
import { DurableObject } from 'cloudflare:workers';
import { markAuthFailed, readBridge, shortHandle } from './bridges';
import { CINEMETA_API_URL } from './cinemeta';
import { MarqueeError, isDeadToken } from './marquee';
import { type OrderingStore, type PassResult, reconcilePass } from './pass';
import {
	BACKOFF_BASE_MS,
	NUDGE_MS,
	ZERO_COUNTS,
	afterRun,
	coalescedAlarmAt,
	rearmDelayMs,
	statusFrom,
	type BlockReason
} from './pass-schedule';
import type { Snapshot } from './reconcile';

const STATUS_KEY = 'status';
const SNAPSHOT_KEY = 'snapshot';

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

export class HandleRoom extends DurableObject<Env> {
	/**
	 * The coalescing entry point. Idempotent inside the window: a second nudge finds the alarm
	 * already due and leaves it where it is, so a burst of events is still one pass.
	 */
	async nudge(): Promise<void> {
		const alarmAt = coalescedAlarmAt(await this.ctx.storage.getAlarm(), Date.now());
		await this.ctx.storage.setAlarm(alarmAt);
	}

	async alarm(): Promise<void> {
		// Armed before the pass, not only after it: firing consumes the alarm, so an invocation killed
		// mid-pass — CPU or wall limit, a deploy, an eviction — would leave a handle with no alarm at
		// all, and nothing re-arms a room that only Marquee-side changes ever need. The normal path
		// below replaces this with the schedule it actually wants.
		const safetyNetAt = Date.now() + BACKOFF_BASE_MS;
		await this.ctx.storage.setAlarm(safetyNetAt);

		const previous = statusFrom(await this.ctx.storage.get<unknown>(STATUS_KEY));
		let result: PassResult | null = null;
		let blocked: BlockReason | null = null;
		let error: string | null = null;

		try {
			({ result, blocked } = await this.runPass());
		} catch (thrown) {
			error = thrown instanceof Error ? thrown.message : String(thrown);
		}

		const counts = result?.counts ?? ZERO_COUNTS;
		const plan = result?.plan ?? null;
		const status = afterRun(previous, new Date().toISOString(), error, counts, plan, blocked);
		await this.ctx.storage.put(STATUS_KEY, status);

		// A truncated plan is work still owed, so it is followed on inside the nudge window; the daily
		// floor is for a handle whose outbound side has nothing to wait for. Not for a dry run, whose
		// plan never drains — following on would re-plan the same truncation every nudge window for ever.
		const delay =
			result?.truncated && plan === null ? NUDGE_MS : rearmDelayMs(status.consecutiveFailures);
		// A pending alarm earlier than the safety net is a nudge that arrived while the pass was
		// running — the echo of the very change that prompted it — and that is fresher news than this
		// schedule. Pushing it out would leave the user's own change waiting for a day.
		const pending = await this.ctx.storage.getAlarm();
		if (pending === null || pending >= safetyNetAt)
			await this.ctx.storage.setAlarm(Date.now() + delay);

		const where = shortHandle(this.ctx.id.name ?? '');
		if (error)
			console.error(
				`[room] ${where} pass failed (${status.consecutiveFailures} in a row): ${error}`
			);
		else if (!result)
			console.log(
				`[room] ${where} pass skipped: ${
					blocked === 'auth-failed' ? 'Marquee rejected the token' : 'nothing to reconcile with'
				}`
			);
		else if (plan)
			console.log(
				`[room] ${where} dry run: ${counts.applied} would be applied, ${counts.conflicted} conflicted, ${counts.skipped} skipped`
			);
		else
			console.log(
				`[room] ${where} pass: ${counts.applied} applied, ${counts.conflicted} conflicted, ${counts.skipped} skipped`
			);
	}

	/** The status route the (not yet built) status page calls through the binding, not publicly. */
	async fetch(request: Request): Promise<Response> {
		if (new URL(request.url).pathname !== '/status')
			return new Response('Not found', { status: 404 });

		return Response.json(statusFrom(await this.ctx.storage.get<unknown>(STATUS_KEY)));
	}

	/**
	 * One pass, and the only part of it that needs workerd: the handle from the id, the credentials
	 * from KV, and the refusal only Marquee's token can cause. Null when there was nothing to
	 * reconcile with — recorded as a skip, never as a pass that found nothing to do — and a `blocked`
	 * reason when the skip is a refusal rather than an idle handle.
	 */
	private async runPass(): Promise<{ result: PassResult | null; blocked: BlockReason | null }> {
		const handle = this.ctx.id.name;
		const bridge = handle ? await readBridge(this.env.BRIDGES, handle) : null;
		// Unpaired, or Marquee already rejected this bridge's token: there is nothing to read, and a
		// pass would fail the same way. A re-pair writes a fresh record and nudges the room, so the
		// refusal is one step from recovery — but the skip has to say which case it was, because a
		// zero-count status on its own reads as a healthy handle with nothing to do.
		if (!handle || !bridge) return { result: null, blocked: null };
		if (bridge.authFailedAt) return { result: null, blocked: 'auth-failed' };

		try {
			const result = await reconcilePass({
				snapshot: await readSnapshot(this.ctx.storage),
				orderings: orderingStore(this.ctx.storage),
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
			return { result, blocked: null };
		} catch (thrown) {
			// The one failure with a decision in it: a rejected token never heals by being retried, so
			// it is recorded for the configure page to show. Only a 401 — the answer our own auth gives
			// — is that; a 403 comes from in front of the Worker, so it is a transient outage and rides
			// the alarm's backoff like any other failure.
			if (thrown instanceof MarqueeError && isDeadToken(thrown.status))
				await markAuthFailed(this.env.BRIDGES, handle, bridge);
			throw thrown;
		}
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
