/**
 * One Durable Object per handle (`idFromName(handle)`): the reconcile's home.
 *
 * The trigger is a nudge, not a payload. Outbound work needs Stremio's state, which only an API
 * call gets, so nothing in the inbound event can carry it — and a Queue cannot debounce or
 * partition per user (no per-key ordering, queue-wide concurrency). So a nudge sets an alarm, the
 * alarm runs one pass, and the pass re-arms the alarm: backoff while failing, the daily floor
 * otherwise.
 *
 * `runPass` is still a stub — the merge wiring is the next change. This class exists first so the
 * binding, the migration, the storage shape and the alarm behaviour can be reviewed on their own.
 */
import { DurableObject } from 'cloudflare:workers';
import { afterRun, coalescedAlarmAt, rearmDelayMs, statusFrom } from './pass-schedule';
import type { Snapshot } from './reconcile';

const STATUS_KEY = 'status';
const SNAPSHOT_KEY = 'snapshot';

/** Bumped when the snapshot's shape changes, so a later pass can migrate it instead of guessing. */
const SNAPSHOT_VERSION = 1;

interface SnapshotRecord {
	version: number;
	items: Snapshot;
}

export class HandleRoom extends DurableObject {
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
		let error: string | null = null;

		try {
			await this.runPass();
		} catch (thrown) {
			error = thrown instanceof Error ? thrown.message : String(thrown);
		}

		const status = afterRun(previous, new Date().toISOString(), error);
		await this.ctx.storage.put(STATUS_KEY, status);
		await this.ctx.storage.setAlarm(Date.now() + rearmDelayMs(status.consecutiveFailures));

		if (error)
			console.error(`[room] pass failed (${status.consecutiveFailures} in a row): ${error}`);
	}

	/** The status route the (not yet built) status page calls through the binding, not publicly. */
	async fetch(request: Request): Promise<Response> {
		if (new URL(request.url).pathname !== '/status')
			return new Response('Not found', { status: 404 });

		return Response.json(statusFrom(await this.ctx.storage.get<unknown>(STATUS_KEY)));
	}

	/**
	 * The merge: read Stremio, read Marquee, plan against `readSnapshot`, apply, then persist the
	 * plan's snapshot. None of that is here yet — a pass currently only proves the plumbing.
	 */
	private async runPass(): Promise<void> {}
}

/** The agreement the merge was last able to reach; empty until a pass records one. */
export async function readSnapshot(storage: DurableObjectStorage): Promise<Snapshot> {
	const record = await storage.get<SnapshotRecord>(SNAPSHOT_KEY);

	return record?.items ?? {};
}

export async function writeSnapshot(storage: DurableObjectStorage, items: Snapshot): Promise<void> {
	await storage.put(SNAPSHOT_KEY, { version: SNAPSHOT_VERSION, items } satisfies SnapshotRecord);
}
