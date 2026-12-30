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
import {
	type MarqueeClient,
	MarqueeError,
	isDeadToken,
	readSyncProbe,
	reportIntegration
} from './marquee';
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
import { applyInbound, type InboundMessage, type Outcome } from './queue';
import { type MetaEntry, datastoreMeta } from './stremio';
import {
	STREMIO_INDEX_VERSION,
	type StremioIndex,
	canonicalMetaString,
	describeInvalidIndexRecord,
	readIndexRecord,
	stremioMetaChanged
} from './stremio-index';

const STATUS_KEY = 'status';
const SNAPSHOT_KEY = 'snapshot';
const SNAPSHOT_META_KEY = 'snapshot:meta';
const snapshotChunkKey = (index: number): string => `snapshot:chunk:${index}`;

/** Stremio's side as the last pass read it: what a delta compares the meta index against. */
const STREMIO_INDEX_KEY = 'stremio-index';
const STREMIO_INDEX_META_KEY = 'stremio-index:meta';
const STREMIO_META_DIGEST_KEY = 'stremio-meta-digest';
const stremioIndexChunkKey = (index: number): string => `stremio-index:chunk:${index}`;

/** Entries per sharded DO storage value so a large library never nears the 2 MiB value ceiling. */
const SHARD_SIZE = 200;

/** Throttle idle `STATUS_KEY` writes to once per 10 minutes instead of every 2-minute probe. */
const PROBE_STATUS_WRITE_INTERVAL_MS = 10 * 60 * 1000;

/** The titles the catalogue has answered that it does not carry, so a create is not re-asked. */
const MISSES_KEY = 'catalogue-misses';

/** The watermark the last pass planned against, which is what makes a probe able to answer at all. */
const SEQUENCE_KEY = 'sequence';

/** The last manual "Sync now" timestamp honored by a completed pass. */
const LAST_SYNC_REQUEST_KEY = 'last-sync-request';

/** Active conflict keys (`${id}:${reason}`) last reported to the integrations hub, for activity dedup. */
const REPORTED_CONFLICTS_KEY = 'reported-conflicts';

const PROVIDER_ID = 'stremio';

const INSTANCE_ID_LENGTH = 12;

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
	#serial: Promise<void> = Promise.resolve();

	private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.#serial.then(fn, fn);
		this.#serial = next.then(
			() => undefined,
			() => undefined
		);
		return next;
	}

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

	/**
	 * Applies an inbound Stremio event inside the room's lock so delayed queue retries cannot
	 * overlap or overwrite a newer reconciled pass.
	 */
	async deliverInbound(body: InboundMessage): Promise<Outcome> {
		return this.runSerialized(async () => {
			const status = statusFrom(await this.ctx.storage.get<unknown>(STATUS_KEY));
			const receivedAt = Date.parse(body.receivedAt);
			const lastPassAt = status.lastRunAt ? Date.parse(status.lastRunAt) : Number.NaN;
			if (
				!Number.isNaN(receivedAt) &&
				!Number.isNaN(lastPassAt) &&
				status.lastError === null &&
				this.env.DRY_RUN !== '1' &&
				receivedAt < lastPassAt
			) {
				console.log(
					`[room] ${shortHandle(body.handle)} ${body.id} stale retry (${body.receivedAt} < ${status.lastRunAt}), dropping`
				);
				return 'ack';
			}

			const { outcome, applied } = await applyInbound(this.env, body);
			if (applied > 0) await this.nudge();
			return outcome;
		});
	}

	/** Clears all Durable Object state and alarms when a handle is unpaired. */
	async reset(): Promise<void> {
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	async alarm(): Promise<void> {
		return this.runSerialized(() => this.#runAlarm());
	}

	async #runAlarm(): Promise<void> {
		// Armed before the run, not only after it: firing consumes the alarm, so an invocation killed
		// mid-run — CPU or wall limit, a deploy, an eviction — would leave a handle with no alarm at all,
		// and nothing else would ever re-arm it. The normal path below replaces this with the schedule
		// it actually wants.
		const safetyNetAt = Date.now() + BACKOFF_BASE_MS;
		await this.ctx.storage.setAlarm(safetyNetAt);

		const previous = statusFrom(await this.ctx.storage.get<unknown>(STATUS_KEY));
		const forced = (await this.ctx.storage.get<boolean>(FORCE_KEY)) === true;
		if (forced) await this.ctx.storage.delete(FORCE_KEY);

		const handle = this.ctx.id.name ?? '';
		const instanceId = handle.slice(0, INSTANCE_ID_LENGTH);
		const runContext: {
			marquee: MarqueeClient | null;
			authFailed: boolean;
			marqueeFailed: boolean;
			createdAt: string | null;
		} = {
			marquee: null,
			authFailed: false,
			marqueeFailed: false,
			createdAt: null
		};

		let outcome: AlarmOutcome = { kind: 'skipped', result: null, blocked: null, probed: false };
		let error: string | null = null;

		try {
			outcome = await this.run(forced, handle, instanceId, runContext);
		} catch (thrown) {
			error = thrown instanceof Error ? thrown.message : String(thrown);
		}

		const where = shortHandle(handle);

		// Unpaired handles purge all DO state (protecting against cross-account leakage on re-pair)
		// and clear the alarm so neither unpaired nor auth-failed handles spin every 2 minutes forever.
		if (error === null && outcome.kind === 'skipped') {
			if (outcome.blocked === 'auth-failed') {
				const ranAt = new Date().toISOString();
				const status = afterRun(previous, ranAt, null, ZERO_COUNTS, null, 'auth-failed');
				await this.ctx.storage.put(STATUS_KEY, status);
				await this.ctx.storage.deleteAlarm();
				console.log(`[room] ${where} pass skipped: Marquee rejected the token`);
				return;
			}

			await this.ctx.storage.deleteAll();
			await this.ctx.storage.deleteAlarm();
			console.log(`[room] ${where} pass skipped: nothing to reconcile with`);
			return;
		}

		const nudgedDuringRun = (await this.ctx.storage.get<boolean>(FORCE_KEY)) === true;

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

		const shouldWriteStatus =
			outcome.kind !== 'probe' ||
			error !== null ||
			previous.lastProbeAt === null ||
			previous.blocked !== null ||
			Date.now() - Date.parse(previous.lastProbeAt) >= PROBE_STATUS_WRITE_INTERVAL_MS;
		if (shouldWriteStatus) await this.ctx.storage.put(STATUS_KEY, status);

		const shouldReport =
			this.env.DRY_RUN !== '1' &&
			runContext.marquee !== null &&
			!runContext.authFailed &&
			!runContext.marqueeFailed &&
			(outcome.kind === 'ran' || error !== null || (outcome.kind === 'probe' && shouldWriteStatus));
		if (shouldReport && runContext.marquee !== null && instanceId.length > 0) {
			try {
				if (outcome.kind === 'ran' && outcome.result) {
					const previousConflictKeys = new Set(
						(await this.ctx.storage.get<string[]>(REPORTED_CONFLICTS_KEY)) ?? []
					);
					const activity = outcome.result.activity.filter(
						(item) =>
							item.action !== 'conflict' ||
							!previousConflictKeys.has(`${item.externalId ?? ''}:${item.detail ?? ''}`)
					);
					await reportIntegration(runContext.marquee, {
						provider: PROVIDER_ID,
						instanceId,
						status: error !== null ? 'error' : 'ok',
						createdAt: runContext.createdAt,
						lastProbeAt: status.lastProbeAt,
						lastRunAt: status.lastRunAt,
						lastAppliedAt: status.lastAppliedAt,
						lastCounts: status.lastCounts,
						lastError: status.lastError,
						conflicts: outcome.result.conflicts,
						activity
					});
					const currentKeys = outcome.result.conflicts.map((c) => `${c.id}:${c.reason}`);
					if (currentKeys.length > 0) {
						await this.ctx.storage.put(REPORTED_CONFLICTS_KEY, currentKeys);
					} else {
						await this.ctx.storage.delete(REPORTED_CONFLICTS_KEY);
					}
				} else {
					await reportIntegration(runContext.marquee, {
						provider: PROVIDER_ID,
						instanceId,
						status: error !== null ? 'error' : 'ok',
						createdAt: runContext.createdAt,
						lastProbeAt: status.lastProbeAt,
						lastRunAt: status.lastRunAt,
						lastAppliedAt: status.lastAppliedAt,
						lastCounts: status.lastCounts,
						lastError: status.lastError,
						activity: []
					});
				}
			} catch (reportError) {
				console.warn(
					`[room] ${where} report failed: ${
						reportError instanceof Error ? reportError.message : String(reportError)
					}`
				);
			}
		}

		// A truncated plan is work still owed, so it is followed on inside the nudge window — and forced,
		// because the next alarm would otherwise probe an unchanged Marquee and never drain it. Not for a
		// dry run, whose plan never drains: following on would re-plan the same truncation for ever.
		const owed = outcome.result?.truncated === true && plan === null;
		if (owed) await this.ctx.storage.put(FORCE_KEY, true);

		const delay = owed || nudgedDuringRun ? NUDGE_MS : rearmDelayMs(status.consecutiveFailures);
		// A pending alarm earlier than the safety net is a nudge that arrived early in the run.
		// If a nudge arrived late (after NUDGE_MS into a slow run), `nudgedDuringRun` keeps it in the
		// nudge window rather than pushing it out to the probe interval or backoff.
		const pending = await this.ctx.storage.getAlarm();
		if (pending === null || pending >= safetyNetAt)
			await this.ctx.storage.setAlarm(Date.now() + delay);

		if (error)
			console.error(
				`[room] ${where} run failed (${status.consecutiveFailures} in a row): ${error}`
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
	private async run(
		forced: boolean,
		handle: string,
		instanceId: string,
		runContext: {
			marquee: MarqueeClient | null;
			authFailed: boolean;
			marqueeFailed: boolean;
			createdAt: string | null;
		}
	): Promise<AlarmOutcome> {
		const bridge = handle
			? await readBridge(this.env.BRIDGES, handle, this.env.BRIDGE_KV_KEY)
			: null;
		// Unpaired, or Marquee already rejected this bridge's token: there is nothing to read, and a
		// pass would fail the same way. A re-pair writes a fresh record and nudges the room, so the
		// refusal is one step from recovery — but the skip has to say which case it was, because a
		// zero-count status on its own reads as a healthy handle with nothing to do.
		if (!handle || !bridge) return { kind: 'skipped', result: null, blocked: null, probed: false };
		if (bridge.authFailedAt) {
			runContext.authFailed = true;
			return { kind: 'skipped', result: null, blocked: 'auth-failed', probed: false };
		}

		const marquee: MarqueeClient = { fetcher: this.env.MARQUEE, token: bridge.marqueeToken };
		runContext.marquee = marquee;
		runContext.createdAt = bridge.createdAt;

		try {
			const probe = await readSyncProbe(marquee, { provider: PROVIDER_ID, instanceId });

			// The cheap path: check Marquee's event watermark, any manual sync request, and Stremio's
			// change index before running a full pass, so Stremio-side playback updates are picked up
			// without waiting for an unrelated Marquee edit. A nudge skips this check and forces a pass.
			const planned = await this.ctx.storage.get<number>(SEQUENCE_KEY);
			const lastSyncRequest = (await this.ctx.storage.get<number>(LAST_SYNC_REQUEST_KEY)) ?? 0;
			const marqueeChanged = passOwed(forced, planned, probe.sequence);
			const syncRequested =
				probe.syncRequestedAt !== null && probe.syncRequestedAt > lastSyncRequest;
			const stremio = { stremioApi: this.env.STREMIO_API_URL, authKey: bridge.stremioAuthKey };
			const indexStore = stremioIndexStore(this.ctx.storage);
			const [previousIndex, storedMetaDigest, meta] = await Promise.all([
				indexStore.read(),
				this.ctx.storage.get<string>(STREMIO_META_DIGEST_KEY),
				datastoreMeta(stremio)
			]);
			const currentMetaDigest = await hashMeta(meta);
			const stremioChanged =
				previousIndex === null ||
				(storedMetaDigest !== undefined
					? currentMetaDigest !== storedMetaDigest
					: stremioMetaChanged(previousIndex, meta));
			if (!marqueeChanged && !syncRequested && !stremioChanged)
				return { kind: 'probe', result: null, blocked: null, probed: true };

			const result = await this.reconcile(bridge, { meta, index: previousIndex });
			const nextMetaDigest =
				result.writtenMeta.length > 0
					? await hashMeta([...meta, ...result.writtenMeta])
					: currentMetaDigest;
			// Recorded only for a pass that returned: one that threw must leave the watermark where it was,
			// or the change it failed to apply would read as settled until Marquee's next write.
			await this.ctx.storage.put(SEQUENCE_KEY, probe.sequence);
			await this.ctx.storage.put(STREMIO_META_DIGEST_KEY, nextMetaDigest);
			if (syncRequested && probe.syncRequestedAt !== null) {
				await this.ctx.storage.put(LAST_SYNC_REQUEST_KEY, probe.syncRequestedAt);
			}

			return { kind: 'ran', result, blocked: null, probed: true };
		} catch (thrown) {
			// The one failure with a decision in it: a rejected token never heals by being retried, so
			// it is recorded for the configure page to show. Only a 401 — the answer our own auth gives
			// — is that; a 403 comes from in front of the Worker, so it is a transient outage and rides
			// the alarm's backoff like any other failure. The probe answers 401 the same way, so it is
			// classified here rather than around the pass alone.
			if (thrown instanceof MarqueeError) {
				runContext.marqueeFailed = true;
				if (isDeadToken(thrown.status)) {
					runContext.authFailed = true;
					await markAuthFailed(this.env.BRIDGES, handle, bridge, this.env.BRIDGE_KV_KEY);
				}
			}
			throw thrown;
		}
	}

	/** One reconcile pass, and the agreement it earns: the whole of what a pass needs from workerd. */
	private async reconcile(
		bridge: BridgeRecord,
		prefetched?: { meta: MetaEntry[]; index: StremioIndex | null }
	): Promise<PassResult> {
		const result = await reconcilePass({
			snapshot: await readSnapshot(this.ctx.storage),
			orderings: orderingStore(this.ctx.storage),
			misses: missStore(this.ctx.storage),
			stremioIndex: stremioIndexStore(this.ctx.storage),
			stremio: { stremioApi: this.env.STREMIO_API_URL, authKey: bridge.stremioAuthKey },
			cinemeta: { cinemetaApi: CINEMETA_API_URL },
			marquee: { fetcher: this.env.MARQUEE, token: bridge.marqueeToken },
			dryRun: this.env.DRY_RUN === '1',
			prefetched
		});

		// Recorded once the writes have gone out: a pass that threw records nothing, and the next one
		// re-plans from the previous agreement. A command Marquee refuses does not hold it back — the
		// merge sees Marquee behind it on the next pass and tries again. A dry run hands back no
		// agreement at all, so nothing is recorded for the writes it did not make.
		if (result.snapshot) await writeSnapshot(this.ctx.storage, result.snapshot);

		return result;
	}
}

interface ShardMeta {
	version: number;
	chunks: number;
}

function isShardMeta(value: unknown, expectedVersion: number): value is ShardMeta {
	const meta = value as Partial<ShardMeta> | null;
	return (
		typeof meta === 'object' &&
		meta !== null &&
		meta.version === expectedVersion &&
		typeof meta.chunks === 'number' &&
		Number.isInteger(meta.chunks) &&
		meta.chunks >= 0
	);
}

async function deleteChunked(storage: DurableObjectStorage, keys: string[]): Promise<void> {
	for (let index = 0; index < keys.length; index += ORDERING_GET_MAX) {
		await storage.delete(keys.slice(index, index + ORDERING_GET_MAX));
	}
}

async function putChunked(
	storage: DurableObjectStorage,
	entries: [string, unknown][]
): Promise<void> {
	for (let index = 0; index < entries.length; index += ORDERING_GET_MAX) {
		await storage.put(Object.fromEntries(entries.slice(index, index + ORDERING_GET_MAX)));
	}
}

/**
 * The agreement the merge was last able to reach; empty until a pass records one.
 * Sharded across `SHARD_SIZE`-entry keys so a large library never hits DO's 2 MiB value limit,
 * with a fallback read for the legacy single-key layout.
 */
export async function readSnapshot(storage: DurableObjectStorage): Promise<Snapshot> {
	const meta = await storage.get<unknown>(SNAPSHOT_META_KEY);
	if (meta !== undefined) {
		if (!isShardMeta(meta, SNAPSHOT_VERSION)) return {};
		if (meta.chunks === 0) return {};

		const keys = Array.from({ length: meta.chunks }, (_, i) => snapshotChunkKey(i));
		const merged: Snapshot = {};
		for (let index = 0; index < keys.length; index += ORDERING_GET_MAX) {
			const batch = await storage.get<Snapshot>(keys.slice(index, index + ORDERING_GET_MAX));
			for (const key of keys.slice(index, index + ORDERING_GET_MAX)) {
				const chunk = batch.get(key);
				if (!chunk || typeof chunk !== 'object') return {};
				Object.assign(merged, chunk);
			}
		}
		return merged;
	}

	const record = await storage.get<SnapshotRecord>(SNAPSHOT_KEY);
	return record?.items ?? {};
}

export async function writeSnapshot(storage: DurableObjectStorage, items: Snapshot): Promise<void> {
	const prevMeta = await storage.get<unknown>(SNAPSHOT_META_KEY);
	const prevChunks = isShardMeta(prevMeta, SNAPSHOT_VERSION) ? prevMeta.chunks : 0;

	const entries = Object.entries(items);
	const chunkCount = Math.ceil(entries.length / SHARD_SIZE);
	const writes: [string, unknown][] = [];
	for (let index = 0; index < chunkCount; index += 1) {
		writes.push([
			snapshotChunkKey(index),
			Object.fromEntries(entries.slice(index * SHARD_SIZE, (index + 1) * SHARD_SIZE))
		]);
	}
	writes.push([
		SNAPSHOT_META_KEY,
		{ version: SNAPSHOT_VERSION, chunks: chunkCount } satisfies ShardMeta
	]);
	await putChunked(storage, writes);

	const staleKeys: string[] = [SNAPSHOT_KEY];
	for (let index = chunkCount; index < prevChunks; index += 1) {
		staleKeys.push(snapshotChunkKey(index));
	}
	await deleteChunked(storage, staleKeys);
}

/** Hashes the canonicalized `datastoreMeta` index so probe comparisons survive ghost IDs. */
async function hashMeta(meta: readonly MetaEntry[]): Promise<string> {
	const digest = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(canonicalMetaString(meta))
	);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The map a delta is computed against — a sibling of the snapshot, sharded per `SHARD_SIZE` entries,
 * failing closed (`null`) if any shard or header is unreadable.
 */
function stremioIndexStore(storage: DurableObjectStorage): StremioIndexStore {
	return {
		async read() {
			const meta = await storage.get<unknown>(STREMIO_INDEX_META_KEY);
			if (meta !== undefined) {
				if (!isShardMeta(meta, STREMIO_INDEX_VERSION)) {
					console.warn('[room] stremio-index header invalid; rebuilding');
					return null;
				}
				if (meta.chunks === 0) return {};

				const keys = Array.from({ length: meta.chunks }, (_, i) => stremioIndexChunkKey(i));
				const merged: StremioIndex = {};
				for (let index = 0; index < keys.length; index += ORDERING_GET_MAX) {
					const batch = await storage.get<unknown>(keys.slice(index, index + ORDERING_GET_MAX));
					for (const key of keys.slice(index, index + ORDERING_GET_MAX)) {
						const record = {
							version: STREMIO_INDEX_VERSION,
							items: batch.get(key)
						};
						const parsed = readIndexRecord(record);
						if (parsed === null) {
							console.warn(
								`[room] stremio-index shard ${key} rejected (${describeInvalidIndexRecord(record)}); rebuilding`
							);
							return null;
						}
						Object.assign(merged, parsed);
					}
				}
				return merged;
			}

			const legacy = await storage.get<unknown>(STREMIO_INDEX_KEY);
			if (legacy === undefined) return null;
			const parsed = readIndexRecord(legacy);
			if (parsed === null) {
				console.warn(
					`[room] stremio-index legacy record rejected (${describeInvalidIndexRecord(legacy)}); rebuilding`
				);
			}
			return parsed;
		},
		async write(items: StremioIndex) {
			const prevMeta = await storage.get<unknown>(STREMIO_INDEX_META_KEY);
			const prevChunks = isShardMeta(prevMeta, STREMIO_INDEX_VERSION) ? prevMeta.chunks : 0;

			const entries = Object.entries(items);
			const chunkCount = Math.ceil(entries.length / SHARD_SIZE);
			const writes: [string, unknown][] = [];
			for (let index = 0; index < chunkCount; index += 1) {
				writes.push([
					stremioIndexChunkKey(index),
					Object.fromEntries(entries.slice(index * SHARD_SIZE, (index + 1) * SHARD_SIZE))
				]);
			}
			writes.push([
				STREMIO_INDEX_META_KEY,
				{ version: STREMIO_INDEX_VERSION, chunks: chunkCount } satisfies ShardMeta
			]);
			await putChunked(storage, writes);

			const staleKeys: string[] = [STREMIO_INDEX_KEY];
			for (let index = chunkCount; index < prevChunks; index += 1) {
				staleKeys.push(stremioIndexChunkKey(index));
			}
			await deleteChunked(storage, staleKeys);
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
			const entries: [string, string[]][] = [...orderings].map(([id, keys]) => [
				orderingKey(id),
				keys
			]);
			await putChunked(storage, entries);
		},

		async drop(ids) {
			if (ids.length > 0) await deleteChunked(storage, ids.map(orderingKey));
		}
	};
}
