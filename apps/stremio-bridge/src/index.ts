/**
 * The Stremio bridge — the only place in this repo that knows Stremio exists.
 *
 * One service, two directions: Stremio calls the **addon** surface (`/<handle>/manifest.json`
 * and the `library` event route) and its events are queued to Marquee, while each handle's
 * Durable Object reconciles the two libraries on an alarm — both directions, merged against a
 * snapshot. Pairing calls **Stremio's account API** once to prove the user's auth key.
 *
 * Nothing here is imported by `apps/web`, and this package imports nothing from it. The only
 * contract between the two deployables is the HTTP API under `apps/web/src/routes/api/v1` — see
 * the "Stremio integration" project for the design.
 */
import { manifest, parseLibraryEvent } from './addon';
import {
	type BridgeRecord,
	deleteBridge,
	isHandle,
	newHandle,
	readBridge,
	shortHandle,
	writeBridge
} from './bridges';
import { pair, renderForm, renderResult } from './configure';
import { nudgeRoom, resetRoom } from './nudge';
import { type InboundMessage, consume } from './queue';
import { readRoomStatus } from './room-status';
import { STREMIO_LINK_API_URL, StremioError, createLinkCode, readLinkCode } from './stremio';

/** The Durable Object class the binding points at; the runtime instantiates it per handle. */
export { HandleRoom } from './handle-room';

/** The addon client is a browser page, so every response needs CORS — preflight included. */
const SECURITY_HEADERS: Record<string, string> = {
	'x-content-type-options': 'nosniff'
};

const CORS: Record<string, string> = {
	...SECURITY_HEADERS,
	'access-control-allow-origin': '*',
	'access-control-allow-headers': '*',
	'access-control-allow-methods': 'GET, POST, OPTIONS'
};

const notFound = () => new Response('Not found', { status: 404, headers: CORS });

const methodNotAllowed = (allow: string) =>
	new Response('Method not allowed', { status: 405, headers: { ...CORS, allow } });

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: {
			...CORS,
			'content-type': 'application/json; charset=utf-8',
			...headers
		}
	});

const redirect = (location: string) =>
	new Response(null, {
		status: 302,
		headers: { ...SECURITY_HEADERS, 'cache-control': 'no-store', location }
	});

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
		if (url.pathname === '/healthz') {
			if (request.method !== 'GET' && request.method !== 'HEAD')
				return methodNotAllowed('GET, HEAD, OPTIONS');
			return health(env, request.method === 'HEAD');
		}

		const segments = url.pathname.split('/').filter(Boolean);

		// Pairing starts by minting a handle into the URL. Nothing is stored until both
		// credentials check out, so a visit costs a KV write only when it succeeds.
		if (segments.length === 0 || (segments.length === 1 && segments[0] === 'configure')) {
			if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS');
			return redirect(`/configure/${newHandle()}`);
		}

		if (segments[0] === 'configure') {
			const [, handle, ...rest] = segments;
			if (!handle || !isHandle(handle) || rest.length > 0) return notFound();

			return configure(request, env, url, handle);
		}

		const [handle, resource, ...rest] = segments;
		if (!isHandle(handle)) return notFound();

		// Unpaired is indistinguishable from unknown: the handle is the only credential here, so
		// answering differently would confirm that a guessed handle exists.
		const bridge = await readBridge(env.BRIDGES, handle, env.BRIDGE_KV_KEY);
		if (!bridge) return notFound();

		// A pure function of the handle, so it can be cached — private, because the id embeds the
		// handle and the client refetches it constantly.
		if (resource === 'manifest.json' && rest.length === 0) {
			if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS');
			return json(manifest(handle), 200, { 'cache-control': 'private, max-age=300' });
		}

		// What the last pass planned or applied. Handle-keyed like the rest of this surface, and never
		// cached, because it changes on every pass.
		if (resource === 'status' && rest.length === 0) {
			if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS');

			const status = await readRoomStatus(env.HANDLE_ROOM, handle);
			return json({ status }, status ? 200 : 503, { 'cache-control': 'no-store' });
		}

		if (resource === 'library' && rest.length > 0)
			return library(request, env, handle, bridge, url, rest);

		return notFound();
	},

	async queue(batch: MessageBatch<InboundMessage>, env: Env): Promise<void> {
		await consume(batch, env);
	}
} satisfies ExportedHandler<Env, InboundMessage>;

/** Exercises the binding, like `apps/web`'s probe exercises D1: a broken KV must not read healthy. */
async function health(env: Env, headOnly = false): Promise<Response> {
	const headers = {
		...SECURITY_HEADERS,
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store'
	};
	try {
		await env.BRIDGES.get('handle:healthz');
		return new Response(headOnly ? null : JSON.stringify({ status: 'ok' }), {
			status: 200,
			headers
		});
	} catch {
		return new Response(headOnly ? null : JSON.stringify({ status: 'unavailable' }), {
			status: 503,
			headers
		});
	}
}

async function tokensMatch(a: string, b: string): Promise<boolean> {
	const encoder = new TextEncoder();
	const [hashA, hashB] = await Promise.all([
		crypto.subtle.digest('SHA-256', encoder.encode(a)),
		crypto.subtle.digest('SHA-256', encoder.encode(b))
	]);
	const bytesA = new Uint8Array(hashA);
	const bytesB = new Uint8Array(hashB);
	let diff = 0;
	for (let index = 0; index < bytesA.length; index += 1)
		diff |= (bytesA[index] ?? 0) ^ (bytesB[index] ?? 0);
	return diff === 0;
}

async function withinConfigureLimit(request: Request, env: Env): Promise<boolean> {
	const limiter = env.CONFIGURE_LIMITER as RateLimit | undefined;
	const key = normalizeIpKey(request);
	if (!limiter || !key) return true;

	try {
		return (await limiter.limit({ key })).success;
	} catch {
		return true;
	}
}

function normalizeIpKey(request: Request): string | null {
	const ip = request.headers.get('cf-connecting-ip')?.trim();
	if (!ip) return null;
	if (!ip.includes(':')) return `ip:${ip}`;

	const [leftPart = '', rightPart] = ip.split('::');
	const left = leftPart ? leftPart.split(':') : [];
	const right = rightPart ? rightPart.split(':') : [];
	const missing = rightPart !== undefined ? Math.max(0, 8 - left.length - right.length) : 0;
	const full = [...left, ...Array.from({ length: missing }, () => '0'), ...right].slice(0, 8);
	const prefix = full.slice(0, 4).map((group) => group.padStart(4, '0'));
	return `ip:${prefix.join(':')}::/64`;
}

async function configure(request: Request, env: Env, url: URL, handle: string): Promise<Response> {
	const existing = await readBridge(env.BRIDGES, handle, env.BRIDGE_KV_KEY);
	// A rejected token is the one state the user has to act on, and this page is where they learn it.
	const state = { paired: Boolean(existing), authFailedAt: existing?.authFailedAt };

	if (request.method === 'GET') return renderForm(handle, state);
	if (request.method !== 'POST') return methodNotAllowed('GET, POST, OPTIONS');

	const origin = request.headers.get('origin');
	const fetchSite = request.headers.get('sec-fetch-site');
	const sameOriginNull = origin === 'null' && fetchSite === 'same-origin';
	if (
		origin !== null
			? origin !== url.origin && !sameOriginNull
			: fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none'
	) {
		return new Response('Forbidden', { status: 403, headers: SECURITY_HEADERS });
	}

	if (!(await withinConfigureLimit(request, env))) {
		return new Response('Too many requests', {
			status: 429,
			headers: {
				...SECURITY_HEADERS,
				'cache-control': 'no-store',
				'content-type': 'text/plain',
				'retry-after': '60'
			}
		});
	}

	const form = await request.formData().catch(() => null);
	// Only a text field is a credential: `String(filePart)` would send "[object File]" upstream
	// and report the failure as a rejected token.
	const field = (name: string): string => {
		const value = form?.get(name);
		return typeof value === 'string' ? value.trim() : '';
	};

	const action = field('action');
	const linkCode = field('linkCode');
	const pendingLinkSession =
		linkCode && /^[A-Za-z0-9]{4,16}$/.test(linkCode)
			? { code: linkCode, link: `${new URL(STREMIO_LINK_API_URL).origin}/${linkCode}` }
			: undefined;

	if (action === 'start-link') {
		try {
			const linkSession = await createLinkCode({ linkApi: STREMIO_LINK_API_URL });
			return renderForm(handle, { ...state, linkSession });
		} catch {
			return renderForm(handle, {
				...state,
				status: 502,
				error: {
					field: 'stremioAuthKey',
					message:
						'Could not start Stremio authorization. Try again or paste your auth key manually.'
				}
			});
		}
	}

	const marqueeToken = field('marqueeToken');
	const manualStremioKey = field('stremioAuthKey');

	if (!marqueeToken)
		return renderForm(handle, {
			...state,
			linkSession: pendingLinkSession,
			error: { field: 'marqueeToken', message: 'The Marquee token is required.' }
		});

	// A handle is a capability to *use* a bridge, not to take it over: repointing one requires
	// the token it is already paired with. Changing account means starting a new bridge.
	if (existing && !(await tokensMatch(marqueeToken, existing.marqueeToken)))
		return renderForm(handle, {
			...state,
			linkSession: pendingLinkSession,
			status: 409,
			error: {
				field: 'marqueeToken',
				message: 'That is not the token this bridge was paired with.'
			}
		});

	if (action === 'unpair') {
		await deleteBridge(env.BRIDGES, handle);
		await resetRoom(env.HANDLE_ROOM, handle);
		return renderResult(url.host, handle, { unpaired: true });
	}

	let stremioAuthKey = manualStremioKey;
	if (!stremioAuthKey && linkCode) {
		try {
			const linkResult = await readLinkCode(linkCode, { linkApi: STREMIO_LINK_API_URL });
			if (linkResult.status === 'pending') {
				return renderForm(handle, {
					...state,
					linkSession: pendingLinkSession,
					error: {
						field: 'stremioAuthKey',
						message:
							'Stremio approval is still pending. Approve the link in Stremio, then click Connect again.'
					}
				});
			}
			stremioAuthKey = linkResult.authKey;
		} catch (thrown) {
			return renderForm(handle, {
				...state,
				linkSession: pendingLinkSession,
				error: {
					field: 'stremioAuthKey',
					message:
						thrown instanceof StremioError && thrown.code !== 0
							? `Stremio answered: ${thrown.message}. Generate a new code and try again.`
							: 'Could not reach Stremio to finish authorization. Try again in a moment.'
				}
			});
		}
	}

	// A paired bridge already holds a key: leaving both manual key and link code empty keeps it.
	if (!stremioAuthKey) stremioAuthKey = existing?.stremioAuthKey || '';

	if (!stremioAuthKey)
		return renderForm(handle, {
			...state,
			error: { field: 'stremioAuthKey', message: 'The Stremio auth key is required.' }
		});

	const result = await pair(
		{
			// The transport is the binding; the URL is only what the pairing records as its provenance.
			marquee: env.MARQUEE,
			// A paired bridge stays bound to the Marquee its token was minted for.
			marqueeUrl: existing?.marqueeUrl ?? env.MARQUEE_API_URL,
			stremioApi: env.STREMIO_API_URL
		},
		{ marqueeToken, stremioAuthKey }
	);

	if (!result.ok)
		return renderForm(handle, {
			...state,
			linkSession: pendingLinkSession,
			error: { field: result.field, message: result.message }
		});

	// A same-owner rotation keeps the pairing's identity: `createdAt` is what a queued message is
	// checked against, so minting a new one would drop every message already in flight for no
	// security gain — the token that proves ownership is unchanged.
	await writeBridge(
		env.BRIDGES,
		handle,
		{
			...result.record,
			createdAt: existing?.createdAt ?? result.record.createdAt,
			updatedAt: new Date().toISOString()
		},
		env.BRIDGE_KV_KEY
	);

	// A freshly paired bridge has never been reconciled, and waiting for the next Stremio event
	// would leave it empty until the user happened to click something.
	await nudgeRoom(env.HANDLE_ROOM, handle);

	return renderResult(url.host, handle);
}

/**
 * `/<handle>/library/{type}/{id}.json`, with the extra props as one more path segment — or, as
 * the protocol also allows, in the query string. Stremio's client is fire-and-forget: it ignores
 * the reply and never retries, so an event we deliberately drop is acknowledged exactly like one
 * we act on, and anything we cannot parse is a 404 rather than a silent success.
 */
async function library(
	request: Request,
	env: Env,
	handle: string,
	bridge: BridgeRecord,
	url: URL,
	rest: string[]
): Promise<Response> {
	// A crawler's HEAD or a stray DELETE must not become a user action once the write path lands.
	if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS');

	const path = rest.join('/');
	if (!path.endsWith('.json')) return notFound();

	const [type, id, ...tail] = path.slice(0, -'.json'.length).split('/');
	if (!type || !id || tail.length > 1) return notFound();

	const parsed = parseLibraryEvent(type, id, tail[0] ?? url.search.slice(1));
	if (parsed.kind === 'invalid') return notFound();

	// The handle is in the line so a dropped event — which is unrecoverable, since the client never
	// retries — is attributable. Truncated, because the full handle is a capability to paste.
	const where = shortHandle(handle);

	if (parsed.kind === 'ignored') {
		console.warn(`[event] ${where} ignored ${parsed.reason}`);
	} else {
		console.log(`[event] ${where} ${JSON.stringify(parsed.event)}`);

		// Queue, then reply: Stremio is waiting, and Marquee (and TMDB behind it) is not fast.
		const message: InboundMessage = {
			...parsed.event,
			handle,
			pairedAt: bridge.createdAt,
			receivedAt: new Date().toISOString()
		};
		try {
			await env.INBOUND.send(message);
		} catch (error) {
			// Nothing to fall back to: the client ignores the reply and never retries.
			console.error(`[event] ${where} could not be queued`, error);
		}
	}

	return json({ success: true }, 200, { 'cache-control': 'no-store' });
}
