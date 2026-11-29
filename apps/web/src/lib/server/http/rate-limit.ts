/** Best-effort, per-isolate defense-in-depth; the real backstop is Cloudflare's edge rate limiting. */
export interface RateLimitResult {
	limited: boolean;
	/** Seconds until the oldest hit ages out (>= 1) — the `Retry-After` value. 0 when not limited. */
	retryAfterSec: number;
}

/** Fails open on purpose, but a binding missing in a deployment says so once per isolate. */
export async function withinRateLimit(
	env: Env | undefined,
	binding: 'PUBLIC_SHARE_LIMITER' | 'APP_RATE_LIMITER',
	key: string | null
): Promise<boolean> {
	// No bindings at all means build/prerender or a unit test, not a deployment missing a binding.
	if (!env) return true;

	const limiter = env[binding];
	if (!limiter) {
		warnOnce(`rate limit: ${binding} is not bound here — no limit is being applied`);
		return true;
	}

	if (!key) return true;

	try {
		return (await limiter.limit({ key })).success;
	} catch (err) {
		console.error('rate limit: binding failed', err);
		return true;
	}
}

const warned = new Set<string>();
function warnOnce(message: string): void {
	if (warned.has(message)) return;
	warned.add(message);
	console.warn(message);
}

/** Deliberately **not** the session cookie: this runs before `authentication`, so any cookie here is caller-chosen. */
export async function rateLimitKey(request: Request): Promise<string | null> {
	const ip = request.headers.get('cf-connecting-ip');
	if (!ip) return null;
	if (!ip.includes(':')) return `ip:${ip}`;

	// `::` expansion isn't worth resolving: any prefix of the written form still lands in the /64 a
	// client actually rotates through.
	const groups = ip.split(':');
	return `ip:${groups.slice(0, 4).join(':')}::/64`;
}

/** The budget key for a verified caller: the account, so several people behind one NAT don't share a budget. */
export function actorRateLimitKey(userId: string | undefined): string | null {
	return userId ? `user:${userId}` : null;
}

/** Logged, not counted: declaring an Analytics Engine binding was rejected at deploy on this account. */
export function noteRateLimited(scope: 'app' | 'share', pathname: string): void {
	console.warn(`rate limit: shed ${scope} request for ${pathname}`);
}

export function slidingWindow(
	hits: number[],
	now: number,
	windowMs: number,
	max: number
): { result: RateLimitResult; kept: number[] } {
	const cutoff = now - windowMs;
	const kept = hits.filter((t) => t > cutoff);
	if (kept.length >= max) {
		const retryAfterSec = Math.max(1, Math.ceil((kept[0] + windowMs - now) / 1000));
		return { result: { limited: true, retryAfterSec }, kept };
	}
	kept.push(now);
	return { result: { limited: false, retryAfterSec: 0 }, kept };
}

/**
 * Budgets for the two sync channels, counted in **events** rather than requests: one request may
 * carry `SYNC_MAX_PUSH` (1,000) of them, so a request window bounds nothing that costs D1 or TMDB
 * work. Two windows because a patient client can stay under a minute and still drain the database.
 *
 * 2,000/minute and 20,000/hour: the largest legitimate push is 1,000 events and a whole bulk-marked
 * season is ~766, so two of either still fit a minute; a 3,000-event restore completes over a couple
 * of minutes, and an hourly 20,000 is ten times that restore — generous for any real client, tight
 * enough that a runaway client can't keep writing at full tilt for an hour.
 */
const SYNC_EVENT_WINDOWS = [
	{ windowMs: 60_000, max: 2_000 },
	{ windowMs: 3_600_000, max: 20_000 }
] as const;

interface Charge {
	at: number;
	count: number;
}
const syncEventCharges = new Map<string, Charge[]>();

export interface SyncEventBudgetResult {
	limited: boolean;
	/** Seconds until the window that overflowed frees enough for the next push; 0 when not limited. */
	retryAfterSec: number;
}

/**
 * Charges `count` events to a user's minute and hour budgets — to both, or to neither: a push over
 * either is rejected whole before anything is written, and the client replays that same batch (event
 * ids make the replay idempotent). Best-effort per isolate, like every window in this module.
 */
export function syncEventBudget(
	userId: string,
	count: number,
	now = Date.now()
): SyncEventBudgetResult {
	if (count <= 0) return { limited: false, retryAfterSec: 0 };

	const longestWindowMs = SYNC_EVENT_WINDOWS[1].windowMs;
	const charges = (syncEventCharges.get(userId) ?? []).filter((c) => now - c.at < longestWindowMs);

	for (const { windowMs, max } of SYNC_EVENT_WINDOWS) {
		const inWindow = charges.filter((c) => now - c.at < windowMs);
		const used = inWindow.reduce((sum, c) => sum + c.count, 0);
		if (used + count <= max) continue;

		// Only the oldest charge can free space, and only by ageing out of this window.
		const oldest = Math.min(...inWindow.map((c) => c.at));
		syncEventCharges.set(userId, charges);
		return {
			limited: true,
			retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000))
		};
	}

	charges.push({ at: now, count });
	syncEventCharges.set(userId, charges);
	return { limited: false, retryAfterSec: 0 };
}
