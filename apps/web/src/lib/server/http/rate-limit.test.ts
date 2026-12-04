import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
	actorRateLimitKey,
	rateLimitKey,
	slidingWindow,
	syncEventBudget,
	withinRateLimit
} from './rate-limit';

describe('slidingWindow', () => {
	it('allows hits under the cap and appends each to the kept list', () => {
		const a = slidingWindow([], 1000, 60_000, 3);
		expect(a.result.limited).toBe(false);
		expect(a.kept).toEqual([1000]);

		const b = slidingWindow(a.kept, 2000, 60_000, 3);
		expect(b.result.limited).toBe(false);
		expect(b.kept).toEqual([1000, 2000]);
	});

	it('limits once the cap is reached within the window, with a Retry-After to the oldest ageing out', () => {
		const hits = [1000, 2000, 3000];
		const { result, kept } = slidingWindow(hits, 3500, 60_000, 3);
		expect(result.limited).toBe(true);
		// oldest (1000) ages out at 1000 + 60000 = 61000; from now (3500) that's 57.5s → ceil 58.
		expect(result.retryAfterSec).toBe(58);
		expect(kept).toEqual(hits);
	});

	it('prunes hits outside the window so the cap only counts recent ones', () => {
		const hits = [1000, 2000, 3000];
		const { result, kept } = slidingWindow(hits, 70_000, 60_000, 3);
		expect(result.limited).toBe(false);
		expect(kept).toEqual([70_000]);
	});

	it('never reports a Retry-After below 1 second', () => {
		// oldest (1000) is still in-window and ages out in 0.5s → clamp up to 1s.
		const { result } = slidingWindow([1000, 1000, 1000], 60_500, 60_000, 3);
		expect(result.limited).toBe(true);
		expect(result.retryAfterSec).toBe(1);
	});
});

describe('syncEventBudget', () => {
	const T = Date.UTC(2026, 0, 1);

	it('lets a full SYNC_MAX_PUSH through', () => {
		expect(syncEventBudget('budget:a', 1_000, T)).toEqual({ limited: false, retryAfterSec: 0 });
	});

	it('charges nothing for a pull-only call', () => {
		expect(syncEventBudget('budget:b', 0, T).limited).toBe(false);
		// and the no-op must not have narrowed the budget either
		expect(syncEventBudget('budget:b', 2_000, T).limited).toBe(false);
	});

	it('lets two full pushes through in one minute', () => {
		expect(syncEventBudget('budget:c', 1_000, T).limited).toBe(false);
		expect(syncEventBudget('budget:c', 1_000, T + 1_000).limited).toBe(false);
	});

	it('rejects the push that would take a user past 2,000 events in a minute', () => {
		syncEventBudget('budget:d', 1_000, T);
		syncEventBudget('budget:d', 1_000, T + 1_000);
		const result = syncEventBudget('budget:d', 1, T + 2_000);
		expect(result.limited).toBe(true);
		// the oldest charge ages out at T + 60000, so from T + 2000 that is 58s
		expect(result.retryAfterSec).toBe(58);
	});

	it('does not charge a rejected push', () => {
		syncEventBudget('budget:e', 2_000, T);
		expect(syncEventBudget('budget:e', 1_000, T + 1_000).limited).toBe(true);
		// the rejected charge is not counted, so the window is fully available once the first one ages out
		expect(syncEventBudget('budget:e', 2_000, T + 60_000).limited).toBe(false);
	});

	it('rejects on the hourly window while the minute window has room', () => {
		// 20 × 1,000 spread 61s apart: never more than one push in a minute, 20,000 over ~20 minutes.
		for (let i = 0; i < 20; i++) {
			expect(syncEventBudget('budget:f', 1_000, T + i * 61_000).limited).toBe(false);
		}
		const result = syncEventBudget('budget:f', 1, T + 20 * 61_000);
		expect(result.limited).toBe(true);
		// the oldest charge (at T) ages out of the hour at T + 3600000 → 2,380s from T + 1,220,000
		expect(result.retryAfterSec).toBe(2_380);
	});

	it('keeps users in separate buckets', () => {
		expect(syncEventBudget('budget:g1', 2_000, T).limited).toBe(false);
		expect(syncEventBudget('budget:g2', 2_000, T).limited).toBe(false);
	});

	it('returns a finite retryAfterSec even when a single push exceeds the window maximum', () => {
		const result = syncEventBudget('budget:oversized', 5_000, T);
		expect(result.limited).toBe(true);
		expect(Number.isFinite(result.retryAfterSec)).toBe(true);
		expect(result.retryAfterSec).toBe(60);
	});
});

function request(opts: { ip?: string; cookie?: string } = {}) {
	return new Request('https://marquee.example/s/movie/603', {
		headers: {
			...(opts.ip ? { 'cf-connecting-ip': opts.ip } : {}),
			...(opts.cookie ? { cookie: opts.cookie } : {})
		}
	});
}

async function ipKey(opts: { ip?: string; cookie?: string } = { ip: '203.0.113.9' }) {
	return rateLimitKey(request(opts));
}

function bindings(limiter: unknown) {
	return { APP_RATE_LIMITER: limiter } as unknown as Env;
}

function limiter(impl: () => Promise<{ success: boolean }>) {
	return { limit: impl } as RateLimit;
}

describe('withinRateLimit', () => {
	it('allows when there are no bindings at all — build, prerender and unit tests have none', async () => {
		expect(await withinRateLimit(undefined, 'APP_RATE_LIMITER', await ipKey())).toBe(true);
	});

	it('allows but says so once when a deployed environment is missing the binding', async () => {
		const bare = {} as unknown as Env;
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		expect(await withinRateLimit(bare, 'APP_RATE_LIMITER', await ipKey())).toBe(true);
		expect(await withinRateLimit(bare, 'APP_RATE_LIMITER', await ipKey())).toBe(true);

		// Once per isolate, not once per request.
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0][0])).toContain('APP_RATE_LIMITER');
		warn.mockRestore();
	});

	it('never keys a request on a cookie the caller chose', async () => {
		// This runs before `authentication`, so a cookie here is unverified input: keying on it would
		// hand anyone who sends a random one a fresh budget with every request.
		expect(await ipKey({ ip: '203.0.113.9', cookie: 'session=forged' })).toBe('ip:203.0.113.9');
		expect(await ipKey({ ip: '203.0.113.9' })).toBe('ip:203.0.113.9');
	});

	it('keys a verified caller by account, so two neighbours on one address do not share one budget', () => {
		expect(actorRateLimitKey('user-1')).toBe('user:user-1');
		expect(actorRateLimitKey(undefined)).toBeNull();
	});

	it('keys by the client IP, grouping IPv6 by its /64 across compressed forms', async () => {
		expect(await rateLimitKey(request({ ip: '203.0.113.9' }))).toBe('ip:203.0.113.9');
		expect(await rateLimitKey(request({ ip: '2001:db8:1:2:aaaa:bbbb:cccc:dddd' }))).toBe(
			'ip:2001:db8:1:2::/64'
		);
		expect(await rateLimitKey(request({ ip: '2001:db8::1' }))).toBe('ip:2001:db8:0:0::/64');
		expect(await rateLimitKey(request({ ip: '2001:0db8:0:0:ffff::99' }))).toBe(
			'ip:2001:db8:0:0::/64'
		);
		expect(await rateLimitKey(request({ ip: '::ffff:198.51.100.7' }))).toBe('ip:198.51.100.7');
		expect(await rateLimitKey(request())).toBeNull();
	});

	it('denies a caller who is over budget, and allows one the limiter itself failed on', async () => {
		expect(
			await withinRateLimit(
				bindings(limiter(async () => ({ success: false }))),
				'APP_RATE_LIMITER',
				await ipKey()
			)
		).toBe(false);

		const broken = limiter(async () => {
			throw new Error('limiter unavailable');
		});
		expect(await withinRateLimit(bindings(broken), 'APP_RATE_LIMITER', await ipKey())).toBe(true);
	});
});

describe('wrangler configuration', () => {
	interface WranglerEnv {
		ratelimits?: { name: string }[];
		previews?: WranglerEnv;
	}

	function parseJsonc(text: string): WranglerEnv {
		let out = '';
		let inString = false;
		for (let i = 0; i < text.length; i++) {
			const char = text[i];
			if (inString) {
				out += char;
				if (char === '\\') out += text[++i] ?? '';
				else if (char === '"') inString = false;
				continue;
			}
			if (char === '"') inString = true;
			else if (char === '/' && text[i + 1] === '/') {
				while (i < text.length && text[i] !== '\n') i++;
				continue;
			}
			out += char;
		}
		return JSON.parse(out);
	}

	// `withinRateLimit` fails open, so a binding missing from an environment is invisible at runtime — this is the only place to catch it.
	it('declares both rate limits in production and in previews', () => {
		const config = parseJsonc(readFileSync(join(process.cwd(), 'wrangler.jsonc'), 'utf8'));
		expect(config.previews).toBeDefined();

		for (const scope of [config, config.previews!]) {
			// Previews inherit nothing, so a binding declared in one scope only means that environment is unlimited.
			const names = (scope.ratelimits ?? []).map((b: { name: string }) => b.name).sort();
			expect(names).toEqual(['APP_RATE_LIMITER', 'PUBLIC_SHARE_LIMITER']);
		}
	});
});
