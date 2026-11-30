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
 */
import { DurableObject } from 'cloudflare:workers';
import { markAuthFailed, readBridge, shortHandle } from './bridges';
import { CINEMETA_API_URL } from './cinemeta';
import { MarqueeError } from './marquee';
import { type OrderingStore, reconcilePass } from './pass';
import {
	type PassCounts,
	ZERO_COUNTS,
	afterRun,
	coalescedAlarmAt,
	rearmDelayMs,
	statusFrom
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
		const previous = statusFrom(await this.ctx.storage.get<unknown>(STATUS_KEY));
		let counts: PassCounts = ZERO_COUNTS;
		let error: string | null = null;

		try {
			counts = await this.runPass();
		} catch (thrown) {
			error = thrown instanceof Error ? thrown.message : String(thrown);
		}

		const status = afterRun(previous, new Date().toISOString(), error, counts);
		await this.ctx.storage.put(STATUS_KEY, status);
		await this.ctx.storage.setAlarm(Date.now() + rearmDelayMs(status.consecutiveFailures));

		const where = shortHandle(this.ctx.id.name ?? '');
		if (error)
			console.error(
				`[room] ${where} pass failed (${status.consecutiveFailures} in a row): ${error}`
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
	 * from KV, and the refusal only Marquee's token can cause.
	 */
	private async runPass(): Promise<PassCounts> {
		const handle = this.ctx.id.name;
		const bridge = handle ? await readBridge(this.env.BRIDGES, handle) : null;
		// Unpaired, or Marquee already rejected this bridge's token: there is nothing to read, and a
		// pass would fail the same way. A re-pair writes a fresh record and nudges the room.
		if (!handle || !bridge || bridge.authFailedAt) return ZERO_COUNTS;

		try {
			const result = await reconcilePass({
				snapshot: await readSnapshot(this.ctx.storage),
				orderings: orderingStore(this.ctx.storage),
				stremio: { stremioApi: this.env.STREMIO_API_URL, authKey: bridge.stremioAuthKey },
				cinemeta: { cinemetaApi: CINEMETA_API_URL },
				marquee: { marqueeUrl: bridge.marqueeUrl, token: bridge.marqueeToken }
			});

			// Recorded once the writes have gone out: a pass that threw records nothing, and the next one
			// re-plans from the previous agreement. A command Marquee refuses does not hold it back — the
			// merge sees Marquee behind it on the next pass and tries again.
			await writeSnapshot(this.ctx.storage, result.snapshot);
			return result.counts;
		} catch (thrown) {
			// The one failure with a decision in it: a rejected token never heals by being retried, so
			// it is recorded for the configure page to show. Everything else is the alarm's to back off.
			if (thrown instanceof MarqueeError && (thrown.status === 401 || thrown.status === 403))
				await markAuthFailed(this.env.BRIDGES, handle, bridge);
			throw thrown;
		}
	}
}

/** The agreement the merge was last able to reach; empty until a pass records one. */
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
