import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newHandle, readBridge, shortHandle, writeBridge, type BridgeRecord } from './bridges';
import worker from './index';
import { fakeFetcher } from './testing/fetcher';
import { memoryKv } from './testing/kv';
import { fakeRooms } from './testing/do';
import { fakeQueue, inboundBatch, inboundMessage } from './testing/queue';
import { stremioAccountApi } from './testing/stremio';

// The generated `Env` pins the deployed URLs as literal types, so the tests use them as-is:
// anything else would need a cast, and these literals are what the deploy actually configures.
const MARQUEE = 'https://marquee.paulbujor.net';
const STREMIO = 'https://api.strem.io/api';
const STREMIO_ORIGIN = new URL(STREMIO).origin;
const TOKEN = 'mqr_test_token';
const AUTH_KEY = 'stremio-test-auth-key';

const record = (overrides: Partial<BridgeRecord> = {}): BridgeRecord => ({
	marqueeToken: TOKEN,
	stremioAuthKey: AUTH_KEY,
	marqueeUrl: MARQUEE,
	createdAt: new Date(0).toISOString(),
	...overrides
});

/**
 * Marquee's binding, one per file: an env is built before a test says what Marquee answers, and
 * `stubServices` re-points the double. Stremio stays on the public `fetch`.
 */
const marquee = fakeFetcher();

const allowAll: RateLimit = {
	limit: async () => ({ success: true })
};

const env = (
	BRIDGES = memoryKv(),
	INBOUND = fakeQueue().binding,
	ROOMS = fakeRooms().binding,
	CONFIGURE_LIMITER: RateLimit = allowAll
): Env => ({
	BRIDGES,
	INBOUND,
	HANDLE_ROOM: ROOMS,
	CONFIGURE_LIMITER,
	MARQUEE: marquee.fetcher,
	MARQUEE_API_URL: MARQUEE,
	STREMIO_API_URL: STREMIO
});

const call = (path: string, init?: RequestInit, bindings = env()) =>
	worker.fetch(new Request(`https://bridge.test${path}`, init), bindings);

const form = (fields: Record<string, string>) => {
	const body = new FormData();
	for (const [key, value] of Object.entries(fields)) body.set(key, value);
	return { method: 'POST', body };
};

/** A handle whose KV record already exists, as if pairing had run. */
async function paired(): Promise<{
	handle: string;
	bindings: Env;
	queue: ReturnType<typeof fakeQueue>;
}> {
	const queue = fakeQueue();
	const bindings = env(memoryKv(), queue.binding);
	const handle = newHandle();
	await writeBridge(bindings.BRIDGES, handle, record());
	return { handle, bindings, queue };
}

/**
 * Routes the two services the bridge calls — Marquee's read model through its binding, Stremio's
 * account API through `fetch` — and throws on anything else, so a new outbound call to the public
 * network can never pass unnoticed.
 */
function stubServices(options: { token?: string; authKey?: string } = {}) {
	const account = stremioAccountApi({ authKey: options.authKey ?? AUTH_KEY });

	marquee.answers((_url, init) => {
		const auth = new Headers(init?.headers).get('authorization');
		// The shape matters: a 200 that is not this envelope must not read as a valid token.
		return auth === `Bearer ${options.token ?? TOKEN}`
			? Response.json({ entries: [], nextCursor: null })
			: Response.json({ title: 'Unauthorized' }, { status: 401 });
	});

	const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (new URL(url).origin === STREMIO_ORIGIN) return account.fetch(url, init);

		throw new Error(`unexpected fetch: ${url}`);
	});

	vi.stubGlobal('fetch', fetch);
	return { account, fetch };
}

beforeEach(() => {
	marquee.calls.length = 0;
	marquee.answers(() => Response.json({ entries: [], nextCursor: null }));
});

afterEach(() => vi.unstubAllGlobals());

describe('routing', () => {
	it('answers the readiness probe without touching a handle', async () => {
		const res = await call('/healthz');

		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
		expect(await res.json()).toEqual({ status: 'ok' });
	});

	// A bridge with a dead binding must not report healthy — the point of the probe.
	it('reports unavailable when the KV binding is broken', async () => {
		// SAFETY: health calls only `get`; the other KVNamespace members are never reached.
		const broken = {
			get: async () => Promise.reject(new Error('BRIDGES down'))
		} as unknown as KVNamespace;

		const res = await call('/healthz', undefined, env(broken));

		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ status: 'unavailable' });
	});

	it('mints a handle for a fresh pairing', async () => {
		for (const path of ['/', '/configure']) {
			const res = await call(path);

			expect(res.status).toBe(302);
			expect(res.headers.get('cache-control')).toBe('no-store');
			expect(res.headers.get('access-control-allow-origin')).toBeNull();
			expect(res.headers.get('location')).toMatch(/^\/configure\/sbr_[A-Za-z0-9_-]{43}$/);
		}
	});

	// The handle is the only credential on the addon surface, so an unknown one must be
	// indistinguishable from any other unknown path — no echoing, no hint that it was close.
	it('404s an unknown handle without echoing it', async () => {
		const res = await call('/sbr_unknown/manifest.json');

		expect(res.status).toBe(404);
		expect(await res.text()).not.toContain('sbr_unknown');
	});

	// The format check runs before KV: a key we could never have minted must not become a lookup.
	it('rejects a mintable-shaped-but-unknown key before it reaches KV', async () => {
		const bindings = env(memoryKv({ 'handle:abc123': JSON.stringify(record()) }));

		expect((await call('/abc123/manifest.json', undefined, bindings)).status).toBe(404);
	});

	it('404s the paths that are not routes', async () => {
		const { handle, bindings } = await paired();

		for (const path of [
			'/sbr_short/manifest.json',
			'/configure/nope',
			`/configure/${handle}/extra`,
			`/${handle}`,
			`/${handle}/library`,
			`/${handle}/manifest.json/extra`
		]) {
			expect((await call(path, undefined, bindings)).status).toBe(404);
		}
	});

	it('answers CORS preflight', async () => {
		const res = await call('/sbr_unknown/manifest.json', { method: 'OPTIONS' });

		expect(res.status).toBe(204);
		expect(res.headers.get('access-control-allow-origin')).toBe('*');
	});

	// 405 must say what is allowed, and nil-method routes must not fall through to a handler.
	it('answers 405 with an Allow header', async () => {
		const { handle, bindings } = await paired();

		const onConfigure = await call(`/configure/${handle}`, { method: 'PUT' }, bindings);
		expect(onConfigure.status).toBe(405);
		expect(onConfigure.headers.get('allow')).toBe('GET, POST, OPTIONS');

		const onLibrary = await call(
			`/${handle}/library/movie/tt0133093/action=watched.json`,
			{ method: 'DELETE' },
			bindings
		);
		expect(onLibrary.status).toBe(405);
		expect(onLibrary.headers.get('allow')).toBe('GET, OPTIONS');

		const onHealth = await call('/healthz', { method: 'POST' }, bindings);
		expect(onHealth.status).toBe(405);
		expect(onHealth.headers.get('allow')).toBe('GET, HEAD, OPTIONS');

		const onRoot = await call('/', { method: 'POST' }, bindings);
		expect(onRoot.status).toBe(405);
		expect(onRoot.headers.get('allow')).toBe('GET, OPTIONS');

		const onManifest = await call(`/${handle}/manifest.json`, { method: 'POST' }, bindings);
		expect(onManifest.status).toBe(405);
		expect(onManifest.headers.get('allow')).toBe('GET, OPTIONS');
	});

	it('rejects cross-origin POST /configure/:handle requests with 403', async () => {
		const handle = newHandle();
		const body = new FormData();
		body.set('marqueeToken', TOKEN);

		const crossOrigin = await call(`/configure/${handle}`, {
			method: 'POST',
			headers: { origin: 'https://evil.example' },
			body
		});
		expect(crossOrigin.status).toBe(403);

		const crossSite = await call(`/configure/${handle}`, {
			method: 'POST',
			headers: { 'sec-fetch-site': 'cross-site' },
			body
		});
		expect(crossSite.status).toBe(403);

		const nullOriginNoSite = await call(`/configure/${handle}`, {
			method: 'POST',
			headers: { origin: 'null' },
			body
		});
		expect(nullOriginNoSite.status).toBe(403);

		const nullOriginCrossSite = await call(`/configure/${handle}`, {
			method: 'POST',
			headers: { origin: 'null', 'sec-fetch-site': 'cross-site' },
			body
		});
		expect(nullOriginCrossSite.status).toBe(403);

		const sameOriginNull = await call(`/configure/${handle}`, {
			method: 'POST',
			headers: { origin: 'null', 'sec-fetch-site': 'same-origin' },
			body: new FormData()
		});
		expect(sameOriginNull.status).toBe(400);
	});

	it('returns 429 and normalizes compressed IPv6 /64 keys on POST /configure/:handle', async () => {
		const handle = newHandle();
		const seenKeys: string[] = [];
		const limiter: RateLimit = {
			limit: async ({ key }) => {
				seenKeys.push(key);
				return { success: false };
			}
		};
		const bindings = env(memoryKv(), fakeQueue().binding, fakeRooms().binding, limiter);

		const res1 = await call(
			`/configure/${handle}`,
			{
				...form({ marqueeToken: TOKEN, stremioAuthKey: AUTH_KEY }),
				headers: { 'cf-connecting-ip': '2001:db8::1' }
			},
			bindings
		);
		const res2 = await call(
			`/configure/${handle}`,
			{
				...form({ marqueeToken: TOKEN, stremioAuthKey: AUTH_KEY }),
				headers: { 'cf-connecting-ip': '2001:0db8:0:0:abcd::9' }
			},
			bindings
		);

		expect(res1.status).toBe(429);
		expect(res1.headers.get('retry-after')).toBe('60');
		expect(res2.status).toBe(429);
		expect(seenKeys).toEqual(['ip:2001:0db8:0000:0000::/64', 'ip:2001:0db8:0000:0000::/64']);
	});
});

describe('manifest', () => {
	it('serves the paired handle with CORS, cacheable but private', async () => {
		const { handle, bindings } = await paired();
		const res = await call(`/${handle}/manifest.json`, undefined, bindings);

		expect(res.status).toBe(200);
		expect(res.headers.get('access-control-allow-origin')).toBe('*');
		// Private: the id embeds the handle, so no shared cache may keep it.
		expect(res.headers.get('cache-control')).toBe('private, max-age=300');
		expect(await res.json()).toMatchObject({
			id: `org.marquee.bridge.${handle}`,
			version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
			resources: ['library'],
			types: ['movie', 'series'],
			idPrefixes: ['tt'],
			catalogs: []
		});
	});

	it('404s before pairing, so an unfinished bridge cannot be installed', async () => {
		expect((await call(`/${newHandle()}/manifest.json`)).status).toBe(404);
	});
});

describe('pairing', () => {
	it('renders the form for a fresh handle', async () => {
		const res = await call(`/configure/${newHandle()}`);

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain('text/html');
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(res.headers.get('referrer-policy')).toBe('same-origin');
		expect(res.headers.get('x-frame-options')).toBe('DENY');
		expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");

		const html = await res.text();
		expect(html).toContain('name="marqueeToken"');
		expect(html).toContain('name="stremioAuthKey"');
		// The Stremio key is only findable in DevTools, so the primary path never leads with that.
		expect(html).toContain('<details>');
	});

	it('stores both credentials and shows the install URL', async () => {
		const { account, fetch } = stubServices();
		const handle = newHandle();
		const bindings = env();

		const res = await call(
			`/configure/${handle}`,
			form({ marqueeToken: TOKEN, stremioAuthKey: AUTH_KEY }),
			bindings
		);

		expect(res.status).toBe(200);
		expect(await res.text()).toContain(`stremio://bridge.test/${handle}/manifest.json`);
		expect(await readBridge(bindings.BRIDGES, handle)).toMatchObject({
			marqueeToken: TOKEN,
			stremioAuthKey: AUTH_KEY,
			marqueeUrl: MARQUEE
		});

		// One read of Marquee's library — through the binding, so nothing in front of the Worker can
		// answer it — and one Stremio metadata call on the public network.
		expect(marquee.calls.map(({ url }) => url)).toEqual([
			'https://marquee.internal/api/v1/library?limit=1'
		]);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0][0]).toBe(`${STREMIO}/datastoreMeta`);

		// The body is a contract: the double would answer any collection name, so a typo here
		// would pass every other test and break every real pairing.
		expect(account.requests).toEqual([
			{ url: `${STREMIO}/datastoreMeta`, body: { authKey: AUTH_KEY, collection: 'libraryItem' } }
		]);
	});

	// A freshly paired bridge has never been reconciled, so the room is nudged once rather than
	// waiting for the user's first action in Stremio.
	it('nudges the handle\u2019s room once pairing succeeds', async () => {
		stubServices();
		const rooms = fakeRooms();
		const handle = newHandle();

		const res = await call(
			`/configure/${handle}`,
			form({ marqueeToken: TOKEN, stremioAuthKey: AUTH_KEY }),
			env(memoryKv(), fakeQueue().binding, rooms.binding)
		);

		expect(res.status).toBe(200);
		expect(rooms.nudged).toEqual([handle]);
	});

	it('nudges nothing when the pairing is rejected', async () => {
		stubServices();
		const rooms = fakeRooms();
		const handle = newHandle();

		const res = await call(
			`/configure/${handle}`,
			form({ marqueeToken: 'not-a-token', stremioAuthKey: AUTH_KEY }),
			env(memoryKv(), fakeQueue().binding, rooms.binding)
		);

		expect(res.status).toBe(400);
		expect(rooms.nudged).toEqual([]);
	});

	it('rejects a token Marquee does not accept, and stores nothing', async () => {
		const { fetch } = stubServices();
		const handle = newHandle();
		const bindings = env();

		const res = await call(
			`/configure/${handle}`,
			form({ marqueeToken: 'not-a-token', stremioAuthKey: AUTH_KEY }),
			bindings
		);

		expect(res.status).toBe(400);
		expect(await res.text()).toContain('Marquee did not accept that token');
		expect(await readBridge(bindings.BRIDGES, handle)).toBeNull();

		// A bad token is answered before Stremio is called at all.
		expect(fetch).not.toHaveBeenCalled();
		expect(marquee.calls).toHaveLength(1);
	});

	it('refuses a 200 that is not Marquee\u2019s read model', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json({ items: [], nextCursor: null }))
		);
		const bindings = env();
		const handle = newHandle();

		const res = await call(
			`/configure/${handle}`,
			form({ marqueeToken: TOKEN, stremioAuthKey: AUTH_KEY }),
			bindings
		);

		expect(res.status).toBe(400);
		expect(await res.text()).toContain('shape we do not recognise');
		expect(await readBridge(bindings.BRIDGES, handle)).toBeNull();
	});

	it('surfaces the reason Stremio gives for a bad auth key', async () => {
		stubServices({ authKey: 'somebody-elses-key' });
		const handle = newHandle();
		const bindings = env();

		const res = await call(
			`/configure/${handle}`,
			form({ marqueeToken: TOKEN, stremioAuthKey: 'wrong' }),
			bindings
		);

		expect(res.status).toBe(400);
		const html = await res.text();
		expect(html).toContain('sync disabled');
		expect(html).toContain('data-field="stremioAuthKey"');
		expect(await readBridge(bindings.BRIDGES, handle)).toBeNull();
	});

	it('requires each value without calling anything', async () => {
		const { fetch } = stubServices();
		const handle = newHandle();

		const noToken = await call(`/configure/${handle}`, form({ stremioAuthKey: AUTH_KEY }));
		expect(noToken.status).toBe(400);
		const noTokenHtml = await noToken.text();
		expect(noTokenHtml).toContain('Marquee token is required');
		expect(noTokenHtml).toContain('data-field="marqueeToken"');

		const noKey = await call(`/configure/${handle}`, form({ marqueeToken: TOKEN }));
		expect(noKey.status).toBe(400);
		expect(await noKey.text()).toContain('Stremio auth key is required');

		expect(fetch).not.toHaveBeenCalled();
		expect(marquee.calls).toHaveLength(0);
	});

	// A handle is a capability to use a bridge, not to take it over: learning the URL must not
	// be enough to repoint someone's Stremio events into another account.
	it('refuses to repoint a paired bridge with a different token', async () => {
		stubServices({ token: 'attacker-token' });
		const { handle, bindings } = await paired();

		const res = await call(
			`/configure/${handle}`,
			form({ marqueeToken: 'attacker-token', stremioAuthKey: 'attacker-key' }),
			bindings
		);

		expect(res.status).toBe(409);
		expect(await res.text()).toContain('not the token this bridge was paired with');
		expect(await readBridge(bindings.BRIDGES, handle)).toEqual(record());
	});

	it('lets the holder of the token rotate the Stremio key', async () => {
		stubServices({ authKey: 'rotated-key' });
		const { handle, bindings } = await paired();

		const res = await call(
			`/configure/${handle}`,
			form({ marqueeToken: TOKEN, stremioAuthKey: 'rotated-key' }),
			bindings
		);

		expect(res.status).toBe(200);
		expect(await readBridge(bindings.BRIDGES, handle)).toMatchObject({
			marqueeToken: TOKEN,
			stremioAuthKey: 'rotated-key',
			// The pairing's identity is part of its state: minting a new `createdAt` here would drop
			// every message already queued for this bridge, for no security gain.
			createdAt: record().createdAt
		});
	});

	// A paired bridge already holds a key, so the box is optional: recovering a bridge must not send
	// the user hunting for a Stremio credential they never wrote down.
	it('keeps the stored Stremio key when the box is left blank', async () => {
		const { fetch } = stubServices();
		const { handle, bindings } = await paired();

		const res = await call(`/configure/${handle}`, form({ marqueeToken: TOKEN }), bindings);

		expect(res.status).toBe(200);
		expect(await readBridge(bindings.BRIDGES, handle)).toMatchObject({
			...record(),
			updatedAt: expect.any(String)
		});
		// The key it keeps is still one Stremio has to accept before anything is written.
		expect(fetch.mock.calls[0][0]).toBe(`${STREMIO}/datastoreMeta`);
	});

	// The rejected-token state is useless if the page does not show it, which is the only place a
	// user could learn that nothing from Stremio is being saved.
	it('reports a token Marquee has rejected, in words rather than an ISO string', async () => {
		const { handle, bindings } = await paired();
		await writeBridge(bindings.BRIDGES, handle, {
			...record(),
			authFailedAt: '2026-12-01T20:14:01.074Z'
		});

		const html = await (await call(`/configure/${handle}`, undefined, bindings)).text();

		expect(html).toContain('1 Dec 2026, 20:14 UTC');
		expect(html).not.toContain('T20:14:01.074Z');
		expect(html).toContain('nothing from Stremio is being saved');
		// The banner says the state, so the paragraph under it must not say it again.
		expect(html).not.toContain('Paste this bridge');
	});

	// The dead token cannot be swapped for a different one, so the recovery the page offers is a
	// fresh bridge — as a link, not a sentence buried in the banner.
	it('offers a new bridge when the stored token is dead', async () => {
		const { handle, bindings } = await paired();
		await writeBridge(bindings.BRIDGES, handle, {
			...record(),
			authFailedAt: '2026-12-01T20:14:01.074Z'
		});

		const html = await (await call(`/configure/${handle}`, undefined, bindings)).text();

		expect(html).toContain('<a class="button" href="/configure">Start a new bridge</a>');
		expect(html).toContain('addon URL');
	});

	// The record's own url is provenance: a re-pair validates through the binding whatever host the
	// pairing was minted against, so pairing and a pass can never fail differently.
	it('validates a re-pair through the binding, not the record’s url', async () => {
		stubServices();
		const bindings = env();
		const handle = newHandle();
		await writeBridge(bindings.BRIDGES, handle, {
			...record(),
			marqueeUrl: 'https://marquee.example'
		});

		await call(
			`/configure/${handle}`,
			form({ marqueeToken: TOKEN, stremioAuthKey: AUTH_KEY }),
			bindings
		);

		expect(marquee.calls.map(({ url }) => url)).toEqual([
			'https://marquee.internal/api/v1/library?limit=1'
		]);
	});

	it('disconnects only for the holder of the token, and forgets the credentials', async () => {
		const rooms = fakeRooms();
		const handle = newHandle();
		const bindings = env(memoryKv(), fakeQueue().binding, rooms.binding);
		await writeBridge(bindings.BRIDGES, handle, record());

		const refused = await call(
			`/configure/${handle}`,
			form({ marqueeToken: 'not-the-token', action: 'unpair' }),
			bindings
		);
		expect(refused.status).toBe(409);
		expect(await readBridge(bindings.BRIDGES, handle)).not.toBeNull();
		expect(rooms.reset).toEqual([]);

		const ok = await call(
			`/configure/${handle}`,
			form({ marqueeToken: TOKEN, action: 'unpair' }),
			bindings
		);
		expect(ok.status).toBe(200);
		expect(await readBridge(bindings.BRIDGES, handle)).toBeNull();
		expect(rooms.reset).toEqual([handle]);
		expect((await call(`/${handle}/manifest.json`, undefined, bindings)).status).toBe(404);
	});

	// One token field, one form: the second copy of the input is what made the paired page read as
	// a rendering bug, and both actions are submissions of the same one.
	it('shows a paired handle one token field and one form for both actions', async () => {
		const { handle, bindings } = await paired();

		const html = await (await call(`/configure/${handle}`, undefined, bindings)).text();

		expect(html.match(/name="marqueeToken"/g)).toHaveLength(1);
		expect(html.match(/<form /g)).toHaveLength(1);
		expect(html).toContain('>Save</button>');
		expect(html).toContain('name="action" value="unpair"');
	});

	it('guides unpaired users through link.stremio.com authorization without DevTools', async () => {
		const account = stremioAccountApi({ authKey: AUTH_KEY });
		marquee.answers(() => Response.json({ entries: [], nextCursor: null }));

		let approved = false;
		const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url === 'https://link.stremio.com/api/v2/create?type=Create') {
				return Response.json({
					result: { code: 'ABCD', link: 'https://link.stremio.com/ABCD' }
				});
			}
			if (url === 'https://link.stremio.com/api/v2/read?type=Read&code=ABCD') {
				return approved
					? Response.json({ result: { authKey: AUTH_KEY } })
					: Response.json({ error: { code: 101, message: 'Invalid or expired token' } });
			}
			if (new URL(url).origin === STREMIO_ORIGIN) return account.fetch(url, init);
			throw new Error(`unexpected fetch: ${url}`);
		});
		vi.stubGlobal('fetch', fetch);

		const handle = newHandle();
		const keyBytes = Uint8Array.from({ length: 32 }, (_, i) => i + 5);
		const bindings: Env = {
			...env(),
			BRIDGE_KV_KEY: btoa(String.fromCharCode(...keyBytes))
		};

		const step1 = await call(`/configure/${handle}`, form({ action: 'start-link' }), bindings);
		expect(step1.status).toBe(200);
		const step1Html = await step1.text();
		expect(step1Html).toContain('https://link.stremio.com/ABCD');
		expect(step1Html).toContain('name="linkCode" value="ABCD"');

		// Submitting before approving in Stremio keeps the active link session open.
		const pendingRes = await call(
			`/configure/${handle}`,
			form({ marqueeToken: TOKEN, linkCode: 'ABCD' }),
			bindings
		);
		expect(pendingRes.status).toBe(400);
		const pendingHtml = await pendingRes.text();
		expect(pendingHtml).toContain('Stremio approval is still pending');
		expect(pendingHtml).toContain('name="linkCode" value="ABCD"');

		// After approving on Stremio, pairing completes and encrypts KV at rest.
		approved = true;
		const doneRes = await call(
			`/configure/${handle}`,
			form({ marqueeToken: TOKEN, linkCode: 'ABCD' }),
			bindings
		);
		expect(doneRes.status).toBe(200);
		expect(await doneRes.text()).toContain(`stremio://bridge.test/${handle}/manifest.json`);

		const storedRaw = await bindings.BRIDGES.get(`handle:${handle}`);
		expect(storedRaw).not.toContain(AUTH_KEY);
		expect(await readBridge(bindings.BRIDGES, handle, bindings.BRIDGE_KV_KEY)).toMatchObject({
			marqueeToken: TOKEN,
			stremioAuthKey: AUTH_KEY
		});
	});
});

describe('library events', () => {
	const log = () => vi.spyOn(console, 'log').mockImplementation(() => {});

	it('acknowledges a watched movie and queues the intent', async () => {
		const spy = log();
		const { handle, bindings, queue } = await paired();

		const res = await call(
			`/${handle}/library/movie/tt0133093/action=watched.json`,
			undefined,
			bindings
		);

		expect(res.status).toBe(200);
		expect(res.headers.get('access-control-allow-origin')).toBe('*');
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await res.json()).toEqual({ success: true });
		expect(spy).toHaveBeenCalledWith(
			`[event] ${shortHandle(handle)} {"type":"movie","id":"tt0133093","action":"watched","videoIds":[]}`
		);

		// The reply is what Stremio waits for, so the work is queued rather than done inline.
		expect(queue.sent).toEqual([
			{
				handle,
				// The pairing that produced it, so a message cannot cross accounts after a re-pair.
				pairedAt: record().createdAt,
				type: 'movie',
				id: 'tt0133093',
				action: 'watched',
				videoIds: [],
				receivedAt: expect.any(String)
			}
		]);
	});

	// Nothing to fall back to: the client ignores the reply and never retries, so a dead queue
	// must not turn into a 500 the client cannot act on either.
	it('still answers success when the queue is unavailable', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const queue = fakeQueue({ fail: true });
		const bindings = env(memoryKv(), queue.binding);
		const handle = newHandle();
		await writeBridge(bindings.BRIDGES, handle, record());

		const res = await call(
			`/${handle}/library/movie/tt0133093/action=watched.json`,
			undefined,
			bindings
		);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ success: true });
		expect(error).toHaveBeenCalledWith(
			expect.stringContaining('could not be queued'),
			expect.anything()
		);
	});

	// The whole list arrives in one event, so a season mark must decode as one intent.
	it('decodes a season of episodes from one event', async () => {
		const spy = log();
		const { handle, bindings } = await paired();

		const res = await call(
			`/${handle}/library/series/tt0944947/action=watched&videoId=tt0944947%3A1%3A1%2Ctt0944947%3A1%3A2.json`,
			undefined,
			bindings
		);

		expect(await res.json()).toEqual({ success: true });
		expect(spy).toHaveBeenCalledWith(
			`[event] ${shortHandle(handle)} {"type":"show","id":"tt0944947","action":"watched","videoIds":["tt0944947:1:1","tt0944947:1:2"]}`
		);
	});

	// The protocol allows the extra props in the query string too. Acknowledging an event we
	// never looked at is worse than rejecting it: the client does not retry.
	it('reads the extra props from the query string as well', async () => {
		const spy = log();
		const { handle, bindings } = await paired();

		const res = await call(
			`/${handle}/library/series/tt0944947.json?action=unwatched&videoId=tt0944947%3A2%3A5`,
			undefined,
			bindings
		);

		expect(await res.json()).toEqual({ success: true });
		expect(spy).toHaveBeenCalledWith(
			`[event] ${shortHandle(handle)} {"type":"show","id":"tt0944947","action":"unwatched","videoIds":["tt0944947:2:5"]}`
		);
	});

	// The route keeps the evidence and the intent layer acts on it. Filtering here would make
	// "a foreign videoId arrived" indistinguishable from "no videoId arrived", and the latter now
	// widens to the whole title.
	it('keeps a foreign videoId in the event instead of erasing it', async () => {
		log();
		const { handle, bindings, queue } = await paired();

		await call(
			`/${handle}/library/series/tt0944947/action=watched&videoId=tt0133093%3A1%3A1.json`,
			undefined,
			bindings
		);

		expect(queue.sent[0].videoIds).toEqual(['tt0133093:1:1']);
	});

	// Stremio ignores the reply and never retries, so a deliberate drop still says success —
	// answering anything else would only make the client retry what we chose to ignore.
	it('acknowledges an event it deliberately drops, and queues nothing', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { handle, bindings, queue } = await paired();

		for (const path of [
			`/${handle}/library/channel/tt1/action=libraryAdd.json`,
			`/${handle}/library/movie/tt1/action=played.json`,
			`/${handle}/library/movie/tt1.json`
		]) {
			const res = await call(path, undefined, bindings);

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ success: true });
		}

		expect(warn).toHaveBeenCalledWith(`[event] ${shortHandle(handle)} ignored type:channel`);
		expect(warn).toHaveBeenCalledWith(`[event] ${shortHandle(handle)} ignored action:played`);
		expect(queue.sent).toHaveLength(0);
	});

	it('404s a malformed event rather than acknowledging it', async () => {
		const { handle, bindings } = await paired();

		for (const path of [
			`/${handle}/library/movie/tt1/action=watched&videoId=tt%`,
			`/${handle}/library/movie/tt1/action=watched&videoId=tt1.jsonx`,
			`/${handle}/library/movie/yt:abc/action=watched.json`,
			`/${handle}/library/movie`,
			`/${handle}/library/movie/tt1/action=watched/videoId=tt1%3A1%3A1.json`
		]) {
			expect((await call(path, undefined, bindings)).status).toBe(404);
		}
	});

	it('404s an event for an unknown handle', async () => {
		const res = await call(`/${newHandle()}/library/movie/tt1/action=watched.json`);

		expect(res.status).toBe(404);
	});
});

// The exported `queue()` is the wiring Cloudflare actually calls; `consume` is what it delegates
// to, so this is the one test that proves the binding between them.
describe('queue handler', () => {
	it('drains a batch through the worker\u2019s own queue export', async () => {
		for (const method of ['log', 'warn', 'error'] as const)
			vi.spyOn(console, method).mockImplementation(() => {});

		stubServices();
		const { handle, bindings } = await paired();
		const message = inboundMessage({ handle });

		await worker.queue(inboundBatch([message]), bindings);

		expect(message.acked).toBe(true);
	});
});
