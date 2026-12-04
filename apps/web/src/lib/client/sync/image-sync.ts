import { getAllMedia } from '#lib/client/idb/index.js';
import { getMediaImages, putMediaImages, type MediaImageBlobs } from '#lib/client/idb/images.js';
import { isAuthFailure, SessionExpiredError } from '#lib/client/session.js';
import { proxiedImageUrl, BACKDROP_SIZE, POSTER_SIZE } from '#lib/media.js';
import { fetchWithTimeout } from '#lib/resilience.js';

/** Wall-clock budget per image. Best-effort channel, so a stall just skips that image this cycle. */
const IMAGE_TIMEOUT_MS = 20_000;

/** Max titles whose images are fetched in one run (a big list fills in over several cycles). */
export const IMAGE_SYNC_MAX = 12;

/** Pause retries for an image URL that recently failed so 12 dead URLs cannot starve the rest. */
export const IMAGE_FAIL_COOLDOWN_MS = 10 * 60 * 1000;
const failedUntil = new Map<string, number>();

export function resetImageSyncCooldowns(): void {
	failedUntil.clear();
}

function isCoolingDown(key: string, now: number): boolean {
	const until = failedUntil.get(key);
	if (until === undefined) return false;
	if (now >= until) {
		failedUntil.delete(key);
		return false;
	}
	return true;
}

function markFailed(key: string, now: number): void {
	if (failedUntil.size >= 1000) {
		for (const [k, until] of failedUntil) {
			if (now >= until) failedUntil.delete(k);
		}
		if (failedUntil.size >= 1000) {
			const oldest = failedUntil.keys().next().value;
			if (oldest !== undefined) failedUntil.delete(oldest);
		}
	}
	failedUntil.set(key, now + IMAGE_FAIL_COOLDOWN_MS);
}

async function fetchBlob(fetchFn: typeof fetch, url: string): Promise<Blob | null> {
	try {
		const res = await fetchWithTimeout(url, { timeoutMs: IMAGE_TIMEOUT_MS }, fetchFn);
		if (!res.ok) {
			if (isAuthFailure(res.status)) throw new SessionExpiredError('image-sync');
			console.warn(`image sync: fetch ${res.status} for ${url}`);
			return null;
		}
		const blob = await res.blob();
		return blob.size > 0 ? blob : null;
	} catch (err) {
		if (err instanceof SessionExpiredError) throw err;
		// A network throw here is usually just offline — expected for a best-effort channel, stay quiet.
		return null;
	}
}

export async function runImageSync(
	fetchFn: typeof fetch = fetch,
	now: number = Date.now()
): Promise<{ stored: number }> {
	const media = await getAllMedia();
	let stored = 0;
	let processed = 0;

	for (const m of media) {
		if (processed >= IMAGE_SYNC_MAX) break;
		const cached = await getMediaImages(m.id);
		const posterKey = `${m.id}:poster:${m.posterPath}`;
		const backdropKey = `${m.id}:backdrop:${m.backdropPath}`;
		const posterStale =
			m.posterPath !== null &&
			(!cached?.poster || (cached.posterPath !== undefined && cached.posterPath !== m.posterPath));
		const backdropStale =
			m.backdropPath !== null &&
			(!cached?.backdrop ||
				(cached.backdropPath !== undefined && cached.backdropPath !== m.backdropPath));
		const needPoster = posterStale && !isCoolingDown(posterKey, now);
		const needBackdrop = backdropStale && !isCoolingDown(backdropKey, now);
		if (!needPoster && !needBackdrop) continue;

		processed++;
		const updates: MediaImageBlobs = {};
		if (needPoster) {
			const blob = await fetchBlob(fetchFn, proxiedImageUrl(m.posterPath, POSTER_SIZE)!);
			if (blob) {
				updates.poster = blob;
				updates.posterPath = m.posterPath;
				failedUntil.delete(posterKey);
			} else {
				markFailed(posterKey, now);
			}
		}
		if (needBackdrop) {
			const blob = await fetchBlob(fetchFn, proxiedImageUrl(m.backdropPath, BACKDROP_SIZE)!);
			if (blob) {
				updates.backdrop = blob;
				updates.backdropPath = m.backdropPath;
				failedUntil.delete(backdropKey);
			} else {
				markFailed(backdropKey, now);
			}
		}
		if (updates.poster || updates.backdrop) {
			await putMediaImages(m.id, updates);
			stored++;
		}
	}

	return { stored };
}
