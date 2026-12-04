import { runSync, SyncError, toSyncErrorInfo, type SyncErrorInfo } from './sync';
import { runMediaSync } from './media-sync';
import { resetImageSyncCooldowns, runImageSync } from './image-sync';
import { isFullMediaCheckDue, nextFullMediaCheckStamp, shouldRunMediaSync } from './media-gate';
import { SessionExpiredError } from '#lib/client/session.js';
import { session } from '#lib/client/session.svelte.js';
import { CircuitBreaker, withRetry, type RetryOptions } from '#lib/resilience.js';
import { syncLog } from './log.svelte';
import {
	getLastSyncAt,
	setLastSyncAt,
	getLastFullMediaCheck,
	setLastFullMediaCheck,
	getPendingCustomMedia,
	getReferencedMediaIds,
	pruneStaleMedia
} from '#lib/client/idb/index.js';
import { pruneMediaImages } from '#lib/client/idb/images.js';
import { reportClientError } from '#lib/client/report-error.js';

export type SyncStatus = 'idle' | 'syncing' | 'error' | 'offline' | 'signed-out';

const NUDGE_MS = 300;
/** Light polling cadence while the tab is open — also the natural retry cadence after a failure. */
const INTERVAL_MS = 60_000;
/** Per-channel in-cycle retry (2s → 4s), so a transient blip self-heals within one cycle. */
const RETRY: RetryOptions = { maxAttempts: 3, baseMs: 2000, maxMs: 60000 };
/** Trip a channel's breaker after this many consecutive cycle failures, then pause for the cooldown. */
const CIRCUIT = { maxFailures: 3, cooldownMs: 60_000 };

/** A SessionExpiredError must never be retried: the session is gone and every retry is a doomed 401. */
const retriableSync = (err: unknown) =>
	err instanceof SessionExpiredError
		? false
		: !(err instanceof SyncError) || err.status >= 500 || err.status === 429;

/** Honour a 429's `Retry-After` rather than escalating the backoff, which a 429 makes wrong. */
const syncRetryDelay = (err: unknown, computedMs: number): number =>
	err instanceof SyncError && err.retryAfterMs != null ? err.retryAfterMs : computedMs;

class SyncEngine {
	status = $state<SyncStatus>('idle');
	online = $state(true);
	lastError = $state<SyncErrorInfo | null>(null);
	/** Bumped each time a sync pulls+applies remote data, so open views can re-read local state. */
	revision = $state(0);
	/** Epoch ms of the last successful event sync (persisted), or null. */
	lastSyncAt = $state<number | null>(null);
	/** Epoch ms the in-flight cycle began, or null when idle — lets the log show a stall's duration. */
	cycleStartedAt = $state<number | null>(null);

	#running = false;
	#rerun = false;
	#nudgeTimer: ReturnType<typeof setTimeout> | null = null;
	#interval: ReturnType<typeof setInterval> | null = null;
	#teardown: Array<() => void> = [];
	#started = false;
	/** Bumped across start/stop boundaries so an in-flight cycle for a prior session cannot mutate the next one. */
	#epoch = 0;
	/** Epoch ms of the last full media version-diff pass; 0 forces one on the first cycle. */
	#lastFullMediaCheck = 0;
	// Independent breakers so a failing channel never stops the others.
	#events = new CircuitBreaker({ ...CIRCUIT, name: 'sync:events' });
	#media = new CircuitBreaker({ ...CIRCUIT, name: 'sync:media' });
	#images = new CircuitBreaker({ ...CIRCUIT, name: 'sync:images' });

	start(): void {
		if (this.#started || typeof window === 'undefined') return;
		this.#started = true;
		const epoch = ++this.#epoch;

		this.online = navigator.onLine;
		void getLastSyncAt()
			.then((at) => {
				if (epoch !== this.#epoch || !this.#started) return;
				this.lastSyncAt = at;
			})
			.catch(() => {});
		const onVisible = () => {
			if (document.visibilityState === 'visible') this.requestSync();
		};
		const onOnline = () => {
			this.online = true;
			this.requestSync();
		};
		const onOffline = () => {
			this.online = false;
			this.status = 'offline';
		};
		const onFocus = () => this.requestSync();
		document.addEventListener('visibilitychange', onVisible);
		window.addEventListener('online', onOnline);
		window.addEventListener('offline', onOffline);
		window.addEventListener('focus', onFocus);
		this.#teardown.push(
			() => document.removeEventListener('visibilitychange', onVisible),
			() => window.removeEventListener('online', onOnline),
			() => window.removeEventListener('offline', onOffline),
			() => window.removeEventListener('focus', onFocus)
		);

		// The service worker's Background Sync handler wakes us to sync when connectivity returns.
		if ('serviceWorker' in navigator) {
			const onSwMessage = (e: MessageEvent) => {
				if (e.data?.type === 'SYNC') this.requestSync();
			};
			navigator.serviceWorker.addEventListener('message', onSwMessage);
			this.#teardown.push(() =>
				navigator.serviceWorker.removeEventListener('message', onSwMessage)
			);
		}

		// Load the persisted watermark before the first cycle can run, so a relaunch resumes the
		// cadence instead of restarting it at 0; the `#epoch` guard drops it if `stop()` won.
		void getLastFullMediaCheck()
			.then((at) => {
				if (epoch !== this.#epoch || !this.#started) return;
				this.#lastFullMediaCheck = at;
				this.#interval = setInterval(() => this.requestSync(), INTERVAL_MS);
				this.requestSync();
			})
			.catch(() => {});
	}

	stop(): void {
		this.#epoch++;
		this.#teardown.forEach((off) => off());
		this.#teardown = [];
		if (this.#nudgeTimer) clearTimeout(this.#nudgeTimer);
		if (this.#interval) clearInterval(this.#interval);
		this.#nudgeTimer = this.#interval = null;
		this.#started = false;
		this.#rerun = false;
		this.#lastFullMediaCheck = 0;
		this.lastError = null;
		this.cycleStartedAt = null;
		this.#events.recordSuccess();
		this.#media.recordSuccess();
		this.#images.recordSuccess();
		resetImageSyncCooldowns();
	}

	requestSync(): void {
		if (this.#nudgeTimer) return;
		this.#nudgeTimer = setTimeout(() => {
			this.#nudgeTimer = null;
			void this.#sync();
		}, NUDGE_MS);
	}

	/** Killing the 60s interval is what ends the storm of 401 retries. */
	markSignedOut(): void {
		this.stop();
		this.status = 'signed-out';
	}

	/** `null` when the breaker is open (channel skipped this cycle); throws after in-cycle retries. */
	async #runChannel<T>(
		circuit: CircuitBreaker,
		fn: () => Promise<T>,
		retry?: Pick<RetryOptions, 'shouldRetry' | 'retryDelay'>
	): Promise<T | null> {
		if (!circuit.canAttempt()) return null;
		try {
			const value = await withRetry(fn, { ...RETRY, ...retry });
			circuit.recordSuccess();
			return value;
		} catch (err) {
			// An expiry is not a channel fault — rethrow before tripping the breaker so a catch-up sync
			// right after the user signs back in isn't blocked by a 60s cooldown.
			if (err instanceof SessionExpiredError) throw err;
			circuit.recordFailure();
			throw err;
		}
	}

	/** Best-effort Background Sync; iOS/Firefox reject and the online/foreground triggers cover them. */
	#registerBackgroundSync(): void {
		if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
		navigator.serviceWorker.ready
			.then((reg) => {
				const withSync = reg as ServiceWorkerRegistration & {
					sync?: { register(tag: string): Promise<void> };
				};
				return withSync.sync?.register('marquee-sync');
			})
			.catch(() => {});
	}

	async #sync(): Promise<void> {
		if (session.expired) {
			this.status = 'signed-out';
			syncLog.add('cycle', 'signed out — sync paused', 'warn');
			return;
		}
		if (typeof navigator !== 'undefined' && !navigator.onLine) {
			this.online = false;
			this.status = 'offline';
			syncLog.add('cycle', 'offline — deferred until reconnect', 'warn');
			this.#registerBackgroundSync(); // flush on reconnect, even if the tab closes first
			return;
		}
		if (this.#running) {
			this.#rerun = true; // fold this request into a follow-up pass
			syncLog.add('cycle', 'already running — folded into a follow-up pass');
			return;
		}
		this.#running = true;
		const epoch = this.#epoch;
		const stale = () => epoch !== this.#epoch;
		this.status = 'syncing';
		const cycleStart = Date.now();
		this.cycleStartedAt = cycleStart;
		syncLog.add('cycle', 'started');
		try {
			let changed = false;
			let pulled = 0; // events pulled this cycle — the sequence-watermark signal for the media gate below
			let pushed = 0; // events pushed this cycle — with `pulled`, gates the cache sweep below

			try {
				syncLog.add('events', 'push + pull…');
				const startedAt = Date.now();
				const res = await this.#runChannel(this.#events, () => runSync(), {
					shouldRetry: retriableSync,
					retryDelay: syncRetryDelay
				});
				if (stale()) return;
				if (res === null) {
					this.status = 'error'; // breaker open — keep the error state, skip the rest
					syncLog.add('events', 'skipped — circuit open after repeated failures', 'error');
					return;
				}
				syncLog.add(
					'events',
					`pushed ${res.pushed}, pulled ${res.pulled} in ${Date.now() - startedAt}ms`
				);
				this.lastError = null;
				const syncedAt = Date.now();
				this.lastSyncAt = syncedAt;
				void setLastSyncAt(syncedAt).catch(() => {});
				pulled = res.pulled;
				pushed = res.pushed;
				if (pulled > 0) changed = true;
			} catch (err) {
				if (stale()) return;
				if (err instanceof SessionExpiredError) {
					session.expire('sync');
					syncLog.add('events', 'session expired — sync paused', 'warn');
					this.status = 'signed-out';
					return;
				}
				this.lastError = toSyncErrorInfo(err, this.#events.failures, Date.now());
				syncLog.add('events', `failed — ${this.lastError.message}`, 'error');
				// Browser-visible; also forward to the observability sink — client-side
				// failures never reach the server `handleError` hook on their own.
				console.error('[sync] event sync failed', this.lastError);
				reportClientError({
					message: this.lastError.message,
					status: this.lastError.status,
					source: 'sync',
					at: this.lastError.at
				});
				this.status = 'error';
				return; // events are the base — don't run media/images on top of a failed event sync
			}

			// Media channel — gated on the event channel's watermark or pending local custom edits.
			const cycleNow = Date.now();
			const hasPendingCustom = (await getPendingCustomMedia(1)).length > 0;
			if (stale()) return;
			const dueForFullCheck = isFullMediaCheckDue(this.#lastFullMediaCheck, cycleNow);
			const runMedia =
				hasPendingCustom || shouldRunMediaSync(pulled, this.#lastFullMediaCheck, cycleNow);
			if (!runMedia) syncLog.add('media', 'skipped — nothing new to ask about');
			if (runMedia) {
				// Also surfaces in the sync indicator; same shape as the event channel: a breaker-open
				// skip or a throw flips the status and skips images this cycle.
				try {
					syncLog.add('media', `${dueForFullCheck ? 'full version-diff' : 'light'} pass…`);
					const startedAt = Date.now();
					const mediaRes = await this.#runChannel(
						this.#media,
						() => runMediaSync({ fullCheck: dueForFullCheck }),
						{ shouldRetry: retriableSync, retryDelay: syncRetryDelay }
					);
					if (stale()) return;
					if (mediaRes === null) {
						this.status = 'error';
						syncLog.add('media', 'skipped — circuit open after repeated failures', 'error');
						return;
					}
					syncLog.add(
						'media',
						`applied ${mediaRes.applied}${mediaRes.pushed > 0 ? `, backed up ${mediaRes.pushed}` : ''} in ${Date.now() - startedAt}ms`
					);
					const nextCheck = nextFullMediaCheckStamp(
						dueForFullCheck,
						true,
						Date.now(),
						this.#lastFullMediaCheck
					);
					if (nextCheck !== this.#lastFullMediaCheck) {
						this.#lastFullMediaCheck = nextCheck;
						void setLastFullMediaCheck(nextCheck).catch(() => {});
					}
					if (mediaRes.applied > 0 || mediaRes.pushed > 0) changed = true;
				} catch (err) {
					if (stale()) return;
					if (err instanceof SessionExpiredError) {
						session.expire('media-sync');
						syncLog.add('media', 'session expired — sync paused', 'warn');
						this.status = 'signed-out';
						return;
					}
					this.lastError = toSyncErrorInfo(err, this.#media.failures, Date.now());
					syncLog.add('media', `failed — ${this.lastError.message}`, 'error');
					console.error('[sync] media sync failed', this.lastError);
					reportClientError({
						message: this.lastError.message,
						status: this.lastError.status,
						source: 'media-sync',
						at: this.lastError.at
					});
					this.status = 'error';
					return;
				}
			}

			// Image channel — best-effort (blobs for already-known media); never flips the status.
			try {
				syncLog.add('images', 'caching posters…');
				const startedAt = Date.now();
				const res = await this.#runChannel(this.#images, () => runImageSync(), {
					shouldRetry: retriableSync,
					retryDelay: syncRetryDelay
				});
				if (stale()) return;
				if (res && res.stored > 0) changed = true;
				syncLog.add('images', `stored ${res?.stored ?? 0} in ${Date.now() - startedAt}ms`);
			} catch (err) {
				if (stale()) return;
				if (err instanceof SessionExpiredError) {
					session.expire('image-sync');
					syncLog.add('images', 'session expired — sync paused', 'warn');
					this.status = 'signed-out';
					return;
				}
				syncLog.add('images', `failed — ${String(err)}`, 'warn');
				console.warn('[sync] image sync failed (will retry later)', err);
			}

			// Local-only, and gated on the cycle having moved events — a removal is either pushed from
			// here or pulled from another device, so an idle tab never rescans the stores.
			if (pushed > 0 || pulled > 0) {
				try {
					const keepIds = new Set(await getReferencedMediaIds());
					if (stale()) return;
					await pruneStaleMedia(keepIds);
					if (stale()) return;
					await pruneMediaImages(keepIds);
					syncLog.add('cache', `swept, keeping ${keepIds.size} titles`);
				} catch (err) {
					syncLog.add('cache', `sweep failed — ${String(err)}`, 'warn');
					console.warn('[sync] cache sweep failed (will retry next cycle)', err);
				}
			}

			if (stale()) return;
			if (changed) this.revision++;
			this.status = 'idle';
		} finally {
			syncLog.add('cycle', `finished (${this.status}) in ${Date.now() - cycleStart}ms`);
			this.cycleStartedAt = null;
			this.#running = false;
			if (this.#rerun && !stale()) {
				this.#rerun = false;
				this.requestSync();
			} else {
				this.#rerun = false;
			}
		}
	}
}

export const sync = new SyncEngine();
