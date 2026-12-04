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

/** Normalizes a client IP for rate-limit buckets: IPv4 verbatim, IPv6 expanded and masked to /64. */
export function normalizeClientIp(ip: string | null | undefined): string | null {
	const raw = ip?.trim();
	if (!raw) return null;
	const clean = raw.split('%', 1)[0];
	if (!clean.includes(':')) return clean;

	const halves = clean.split('::');
	if (halves.length > 2) return clean;

	const expandSide = (side: string): string[] | null => {
		if (!side) return [];
		const out: string[] = [];
		for (const part of side.split(':')) {
			if (part.includes('.')) {
				const octets = part.split('.').map(Number);
				if (octets.length === 4 && octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
					out.push(((octets[0] << 8) | octets[1]).toString(16));
					out.push(((octets[2] << 8) | octets[3]).toString(16));
					continue;
				}
				return null;
			}
			if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
			out.push(parseInt(part, 16).toString(16));
		}
		return out;
	};

	const left = expandSide(halves[0]);
	const right = halves.length === 2 ? expandSide(halves[1]) : [];
	if (!left || !right) return clean;

	const missing = 8 - left.length - right.length;
	if (missing < 0 || (halves.length === 1 && missing !== 0)) return clean;

	const full = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
	// Unwrap IPv4-mapped addresses (`::ffff:a.b.c.d`) so unrelated IPv4 callers never share one /64 bucket.
	if (
		full[0] === '0' &&
		full[1] === '0' &&
		full[2] === '0' &&
		full[3] === '0' &&
		full[4] === '0' &&
		full[5] === 'ffff'
	) {
		const hi = parseInt(full[6], 16);
		const lo = parseInt(full[7], 16);
		return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
	}
	return `${full.slice(0, 4).join(':')}::/64`;
}

/** Deliberately **not** the session cookie: this runs before `authentication`, so any cookie here is caller-chosen. */
export async function rateLimitKey(request: Request): Promise<string | null> {
	const ip = normalizeClientIp(request.headers.get('cf-connecting-ip'));
	return ip ? `ip:${ip}` : null;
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
const SYNC_EVENT_BUDGET_MAX_USERS = 5_000;

export function syncEventBudget(
	userId: string,
	count: number,
	now = Date.now()
): SyncEventBudgetResult {
	if (count <= 0) return { limited: false, retryAfterSec: 0 };

	const longestWindowMs = SYNC_EVENT_WINDOWS[1].windowMs;
	const existing = syncEventCharges.get(userId);
	const charges = existing ? existing.filter((c) => now - c.at < longestWindowMs) : [];
	if (existing && charges.length === 0) syncEventCharges.delete(userId);

	for (const { windowMs, max } of SYNC_EVENT_WINDOWS) {
		const inWindow = charges.filter((c) => now - c.at < windowMs);
		const used = inWindow.reduce((sum, c) => sum + c.count, 0);
		if (used + count <= max) continue;

		// Only the oldest charge can free space, and only by ageing out of this window.
		const oldest = inWindow.length > 0 ? Math.min(...inWindow.map((c) => c.at)) : now;
		if (charges.length > 0) syncEventCharges.set(userId, charges);
		return {
			limited: true,
			retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000))
		};
	}

	if (!syncEventCharges.has(userId) && syncEventCharges.size >= SYNC_EVENT_BUDGET_MAX_USERS) {
		for (const [key, entries] of syncEventCharges) {
			if (entries.every((c) => now - c.at >= longestWindowMs)) syncEventCharges.delete(key);
		}
		if (syncEventCharges.size >= SYNC_EVENT_BUDGET_MAX_USERS) {
			const oldestKey = syncEventCharges.keys().next().value;
			if (oldestKey !== undefined) syncEventCharges.delete(oldestKey);
		}
	}

	charges.push({ at: now, count });
	syncEventCharges.set(userId, charges);
	return { limited: false, retryAfterSec: 0 };
}
