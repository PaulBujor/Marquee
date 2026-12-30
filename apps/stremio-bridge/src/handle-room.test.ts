import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeRecord } from './bridges';
import { readBridge } from './bridges';
import { HandleRoom, readSnapshot, writeSnapshot } from './handle-room';
import type { LibraryEntry } from './marquee';
import { CATALOGUE_LOOKUPS_MAX } from './pass';
import {
	BACKOFF_BASE_MS,
	NUDGE_MS,
	PROBE_INTERVAL_MS,
	ZERO_COUNTS,
	type RoomStatus
} from './pass-schedule';
import type { Snapshot } from './reconcile';
import { cinemetaApi } from './testing/cinemeta';
import { fakeStorage } from './testing/do';
import { memoryKv } from './testing/kv';
import {
	type LibraryItem,
	libraryItem,
	stremioAccountApi,
	watchedBitfield
} from './testing/stremio';

const HANDLE = 'sbr_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
const SERIES = 'tt0944947';
const KEYS = [`${SERIES}:1:1`, `${SERIES}:1:2`];

const API = 'https://api.strem.io/api';
const CATALOGUE = 'https://v3-cinemeta.strem.io';
const MARQUEE = 'https://marquee.paulbujor.net';

const record: BridgeRecord = {
	marqueeToken: 'mqr_test',
	stremioAuthKey: 'marquee-test-auth-key',
	marqueeUrl: MARQUEE,
	createdAt: '2024-01-01T00:00:00.000Z'
};

/**
 * The three upstreams the pass calls, routed by URL: Marquee through its binding, Stremio and
 * Cinemeta through `fetch`. Both come from here, so a call cannot slip out whichever way it goes.
 */
function upstreams(
	options: {
		items?: LibraryItem[];
		/** What Marquee tracks: a title Stremio does not hold is what a pass creates. */
		entries?: LibraryEntry[];
		/** Movie ids the catalogue carries. Every other id it answers 404 for. */
		movies?: string[];
		onCall?: (call: number) => Promise<void> | void;
		/** Marquee's watermark. A test moves `value` to prove a probe turns into a pass. */
		sequence?: { value: number };
		/** Pending manual sync request timestamp returned by `/api/v1/sync-state`. */
		syncRequestedAt?: { value: number | null };
		/** Optional custom handler for `/api/v1/integrations/report`. */
		onReport?: (body: unknown) => Response;
	} = {}
) {
	const account = stremioAccountApi({
		authKey: record.stremioAuthKey,
		items: options.items ?? [
			{
				...libraryItem({ _id: SERIES, name: 'Breaking Bad', type: 'series' }),
				state: {
					...libraryItem().state,
					video_id: KEYS[0],
					watched: watchedBitfield(KEYS).encode([KEYS[0]])
				}
			}
		]
	});
	const catalogue = cinemetaApi({ series: { [SERIES]: KEYS }, movies: options.movies });
	const sequence = options.sequence ?? { value: 0 };
	const syncRequestedAt = options.syncRequestedAt ?? { value: null };
	/** What was asked of Marquee, so "the probe happened but no pass did" is asserted, not assumed. */
	const asked: { path: string; method: string }[] = [];
	const reports: unknown[] = [];
	let calls = 0;

	const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		calls += 1;
		await options.onCall?.(calls);

		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin === new URL(API).origin) return account.fetch(input, init);
		if (url.origin === new URL(CATALOGUE).origin) return catalogue.fetch(input);

		const method = init?.method ?? 'GET';
		if (url.pathname === '/api/v1/sync-state') {
			asked.push({ path: url.pathname, method });
			return Response.json({ sequence: sequence.value, syncRequestedAt: syncRequestedAt.value });
		}
		if (url.pathname === '/api/v1/integrations/report' && method === 'POST') {
			const body: unknown = init?.body ? JSON.parse(String(init.body)) : null;
			reports.push(body);
			if (options.onReport) return options.onReport(body);
			return Response.json({ ok: true, id: 'inst-1' });
		}
		if (url.pathname !== '/api/v1/library') return new Response('Not found', { status: 404 });

		asked.push({ path: url.pathname, method });

		return method === 'POST'
			? Response.json({ applied: 1, unchanged: 0, failed: [] })
			: Response.json({ entries: options.entries ?? [], nextCursor: null });
	};

	return {
		fetch: fetchImpl,
		marquee: { fetch: fetchImpl } as unknown as Fetcher,
		account,
		catalogue,
		sequence,
		syncRequestedAt,
		asked,
		reports,
		/** Every `datastoreGet` read of the library Stremio holds (probes only call `datastoreMeta`). */
		datastoreReads: () => account.requests.filter((one) => /datastoreGet$/.test(one.url)),
		datastoreMetas: () => account.requests.filter((one) => /datastoreMeta$/.test(one.url))
	};
}

/** A binding nothing should reach: a pass that calls it without being wired fails, rather than hangs. */
const unbound = {
	fetch: async () => {
		throw new Error('Marquee binding reached');
	}
} as unknown as Fetcher;

/** A room over in-memory storage, paired or not. */
function room(
	options: {
		bridge?: BridgeRecord | null;
		storage?: ReturnType<typeof fakeStorage>;
		dryRun?: string;
		marquee?: Fetcher;
	} = {}
) {
	const fake = options.storage ?? fakeStorage();
	const bridge = options.bridge === undefined ? record : options.bridge;
	const kv = memoryKv(bridge ? { [`handle:${HANDLE}`]: JSON.stringify(bridge) } : {});

	const env = {
		BRIDGES: kv,
		STREMIO_API_URL: API,
		MARQUEE: options.marquee ?? unbound,
		MARQUEE_API_URL: MARQUEE,
		DRY_RUN: options.dryRun
	} as unknown as Env;

	// SAFETY: the room reaches `id.name` and `storage`, which is what this carries.
	const ctx = { id: { name: HANDLE }, storage: fake.storage } as unknown as DurableObjectState;

	return { room: new HandleRoom(ctx, env), kv, ...fake };
}

/** The status the route serves — what an operator, and the acceptance check, actually reads. */
async function statusOf(handle: HandleRoom): Promise<RoomStatus> {
	const response = await handle.fetch(new Request('https://bridge.test/status'));
	return (await response.json()) as RoomStatus;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('the alarm', () => {
	// Firing consumes the alarm, so an invocation killed mid-pass would leave the handle with none:
	// nothing else re-arms a room that only Marquee-side changes ever need.
	it('is armed before the pass touches the network', async () => {
		const startedAt = Date.now();
		const seen: (number | null)[] = [];
		const upstream = upstreams({ onCall: () => void seen.push(armed()) });
		const { room: handle, armed } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(seen.length).toBeGreaterThan(0);
		for (const at of seen) expect(at).toBeGreaterThanOrEqual(startedAt + BACKOFF_BASE_MS - 1_000);
	});
});

describe('the re-arm', () => {
	it('schedules the probe interval after a successful pass', async () => {
		const upstream = upstreams();
		const { room: handle, armed } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(armed()).toBeGreaterThanOrEqual(Date.now() + PROBE_INTERVAL_MS - 1_000);
	});

	// A nudge that lands during a pass is the echo of the very change that prompted it; pushing it
	// out to the probe interval would leave that change waiting for a probe.
	it('keeps a nudge that arrived while the pass was running', async () => {
		const upstream = upstreams({
			onCall: async (call) => {
				if (call === 1) await handle.nudge();
			}
		});
		const { room: handle, armed, values } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(armed()).toBeLessThanOrEqual(Date.now() + NUDGE_MS + 1_000);
		expect(values.has('status')).toBe(true);
	});

	it('keeps a nudge that arrived >30s into a slow run without pushing it to the probe interval', async () => {
		vi.useFakeTimers();
		try {
			const start = new Date('2026-01-01T00:00:00.000Z').getTime();
			vi.setSystemTime(start);

			const upstream = upstreams({
				onCall: async (call) => {
					if (call === 1) {
						vi.setSystemTime(start + NUDGE_MS + 5_000);
						await handle.nudge();
					}
				}
			});
			const { room: handle, armed, values } = room({ marquee: upstream.marquee });
			vi.stubGlobal('fetch', upstream.fetch);

			await handle.alarm();

			expect(armed()).toBeLessThanOrEqual(Date.now() + NUDGE_MS + 1_000);
			expect(values.get('force-pass')).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('what a pass records', () => {
	// Unpaired rooms purge all stored state and clear the alarm so abandoned handles stop spinning
	// and cannot leak prior account state on re-pair.
	it('purges storage and clears the alarm when a handle is unpaired', async () => {
		const { room: handle, values, armed } = room({ bridge: null });
		values.set('snapshot', { version: 1, items: { [SERIES]: { removed: false, watched: [] } } });

		await handle.alarm();

		expect(values.size).toBe(0);
		expect(armed()).toBeNull();
	});

	it('resets storage and alarm explicitly via reset()', async () => {
		const { room: handle, values, armed } = room();
		await handle.nudge();
		values.set('status', { version: 2 });

		await handle.reset();

		expect(values.size).toBe(0);
		expect(armed()).toBeNull();
	});

	// A rejected token never heals by being retried, so the room clears the alarm (waiting for a
	// re-pair nudge) and records `blocked: 'auth-failed'` so the status explains why it stopped.
	it('records a block and clears the alarm when Marquee already rejected the token', async () => {
		const upstream = upstreams();
		const fetch = vi.fn(upstream.fetch);
		const marquee = vi.fn(upstream.marquee.fetch);
		const { room: handle, armed } = room({
			bridge: { ...record, authFailedAt: '2024-02-01T00:00:00.000Z' },
			marquee: { fetch: marquee } as unknown as Fetcher
		});
		vi.stubGlobal('fetch', fetch);

		await handle.alarm();

		// Neither side is read: a rejected token is not a pass that failed again.
		expect(fetch).not.toHaveBeenCalled();
		expect(marquee).not.toHaveBeenCalled();
		expect(armed()).toBeNull();
		expect(await statusOf(handle)).toMatchObject({
			blocked: 'auth-failed',
			lastCounts: ZERO_COUNTS,
			consecutiveFailures: 0,
			lastError: null
		});
	});

	// The regression that hid this: a parked handle and a pass that found nothing to do are both
	// zero-count, error-free records. Only `blocked` separates them.
	it('tells a blocked handle apart from a clean pass with zero counts', async () => {
		const quiet = upstreams({ items: [] });
		const clean = room({ marquee: quiet.marquee });
		vi.stubGlobal('fetch', quiet.fetch);
		await clean.room.alarm();

		const parked = room({ bridge: { ...record, authFailedAt: '2024-02-01T00:00:00.000Z' } });
		await parked.room.alarm();

		// Both are zero-count and error-free records; `blocked` is the only field that separates them.
		expect(await statusOf(clean.room)).toMatchObject({ blocked: null, lastCounts: ZERO_COUNTS });
		expect(await statusOf(parked.room)).toMatchObject({
			blocked: 'auth-failed',
			lastCounts: ZERO_COUNTS
		});
	});

	// Only 401 is a verdict on the token — our app never answers 403 for auth, so a 403 came from in
	// front of it and is an outage the alarm retries on its backoff.
	it('retries a pass Marquee answered 403 for, without calling the token dead', async () => {
		const upstream = upstreams();
		const marquee = vi.fn(
			async () =>
				new Response('blocked', {
					status: 403,
					headers: { 'cf-ray': '9ae3b0f2dae1e3a1-CDG', server: 'cloudflare' }
				})
		);
		const {
			room: handle,
			kv,
			armed
		} = room({
			marquee: { fetch: marquee } as unknown as Fetcher
		});
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect((await readBridge(kv, HANDLE))?.authFailedAt).toBeUndefined();
		// A failure, not a refusal: counted toward the backoff, and the edge's own words kept.
		const status = await statusOf(handle);
		expect(status).toMatchObject({ blocked: null, consecutiveFailures: 1 });
		expect(status.lastError).toContain('403');
		expect(armed()).toBeLessThanOrEqual(Date.now() + BACKOFF_BASE_MS + 1_000);

		// Retried: the next alarm attempts the pass again rather than skipping it.
		await handle.alarm();
		expect(marquee).toHaveBeenCalledTimes(2);
		expect(await statusOf(handle)).toMatchObject({ consecutiveFailures: 2 });
	});

	it('records a token Marquee answered 401 for, then parks the handle', async () => {
		const upstream = upstreams();
		const marquee = vi.fn(async () => new Response('nope', { status: 401 }));
		const { room: handle, kv } = room({ marquee: { fetch: marquee } as unknown as Fetcher });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect((await readBridge(kv, HANDLE))?.authFailedAt).toEqual(expect.any(String));
		// The pass that met the rejection failed; the block belongs to the one that refuses to run.
		expect(await statusOf(handle)).toMatchObject({ blocked: null, consecutiveFailures: 1 });

		await handle.alarm();
		const parked = await statusOf(handle);
		expect(parked).toMatchObject({ blocked: 'auth-failed', consecutiveFailures: 0 });
		expect(marquee).toHaveBeenCalledTimes(1);
	});

	// Recovery is one step: re-pairing writes a fresh record and nudges the room, and the first alarm
	// after it runs a real pass — so the block must clear rather than outlive the pairing that fixed it.
	it('runs a real pass once the record no longer records a rejection', async () => {
		const upstream = upstreams();
		const { room: handle, kv } = room({
			bridge: { ...record, authFailedAt: '2024-02-01T00:00:00.000Z' },
			marquee: upstream.marquee
		});
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();
		expect(await statusOf(handle)).toMatchObject({ blocked: 'auth-failed' });

		// What re-pairing does to the record.
		await kv.put(`handle:${HANDLE}`, JSON.stringify(record));
		await handle.alarm();

		await expect(statusOf(handle)).resolves.toMatchObject({
			blocked: null,
			lastCounts: { applied: 1, conflicted: 0, skipped: 0 },
			consecutiveFailures: 0
		});
	});

	it('survives a Stremio refusal, records it, and backs off', async () => {
		const { room: handle, values, armed } = room();
		vi.stubGlobal('fetch', () => Promise.resolve(new Response('Not found', { status: 500 })));

		await handle.alarm();

		expect(values.get('status')).toMatchObject({ consecutiveFailures: 1 });
		expect(armed()).toBeLessThanOrEqual(Date.now() + BACKOFF_BASE_MS + 1_000);
	});
});

describe('the probe', () => {
	/** A room that has run its first pass, so a watermark has been planned against. */
	async function settled(options: Parameters<typeof upstreams>[0] = {}) {
		const upstream = upstreams(options);
		const settledRoom = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await settledRoom.room.alarm();
		// Only what the *next* alarm does is under test here.
		upstream.asked.length = 0;
		upstream.account.requests.length = 0;

		return { ...settledRoom, upstream };
	}

	const libraryReads = (asked: { path: string; method: string }[]) =>
		asked.filter((one) => one.path === '/api/v1/library');

	// The cheap path, and the reason the interval can be minutes rather than a day: a settled handle
	// checks both change markers (`sync-state` and `datastoreMeta`), and reads neither library.
	it('runs no pass when neither Marquee sequence nor Stremio meta moved', async () => {
		const { room: handle, upstream } = await settled();

		await handle.alarm();

		expect(upstream.asked).toEqual([{ path: '/api/v1/sync-state', method: 'GET' }]);
		expect(upstream.datastoreMetas()).toHaveLength(1);
		expect(upstream.datastoreReads()).toHaveLength(0);
	});

	it('runs a pass and pushes Stremio changes when only Stremio mtime moved', async () => {
		const initialItem = {
			...libraryItem({ _id: SERIES, name: 'Breaking Bad', type: 'series' }),
			_mtime: '2024-01-01T00:00:00.000Z',
			state: {
				...libraryItem().state,
				video_id: KEYS[0],
				watched: watchedBitfield(KEYS).encode([KEYS[0]])
			}
		};
		const { room: handle, upstream } = await settled({
			items: [initialItem],
			entries: [
				{
					imdbId: SERIES,
					tracking: { mediaId: 'media-1', status: 'watching', removed: false },
					media: { id: 'media-1', type: 'show' },
					episodes: [{ season: 1, episode: 1, watched: true }]
				}
			]
		});

		// Simulate Stremio playback finishing episode 2 without firing an addon webhook.
		const updatedItem = {
			...initialItem,
			_mtime: '2024-01-02T00:00:00.000Z',
			state: {
				...initialItem.state,
				video_id: KEYS[1],
				watched: watchedBitfield(KEYS).encode(KEYS)
			}
		};
		await upstream.account.fetch(`${API}/datastorePut`, {
			method: 'POST',
			body: JSON.stringify({
				authKey: record.stremioAuthKey,
				collection: 'libraryItem',
				changes: [updatedItem]
			})
		});
		upstream.account.requests.length = 0;

		await handle.alarm();

		// Reused the probe's datastoreMeta without issuing a second one.
		expect(upstream.datastoreMetas()).toHaveLength(1);
		expect(upstream.datastoreReads()).toHaveLength(1);
		expect(libraryReads(upstream.asked).length).toBeGreaterThan(0);
		expect(
			upstream.asked.some((one) => one.path === '/api/v1/library' && one.method === 'POST')
		).toBe(true);
	});

	it('backs off when datastoreMeta fails during a probe without marking the token dead', async () => {
		const { room: handle, kv, upstream } = await settled();
		vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname.endsWith('/datastoreMeta')) return new Response('boom', { status: 500 });
			return upstream.fetch(input, init);
		});

		await handle.alarm();

		expect((await readBridge(kv, HANDLE))?.authFailedAt).toBeUndefined();
		expect(await statusOf(handle)).toMatchObject({ blocked: null, consecutiveFailures: 1 });
	});

	it('re-arms on the probe interval after a probe that found nothing', async () => {
		const { room: handle, armed, upstream } = await settled();

		await handle.alarm();

		expect(upstream.datastoreReads()).toHaveLength(0);
		expect(armed()).toBeGreaterThanOrEqual(Date.now() + PROBE_INTERVAL_MS - 1_000);
	});

	// The lesson from the 403: a quiet handle and a dead one both do nothing, so the status has to
	// carry the difference. A probe moves `lastProbeAt` and nothing else.
	it('records when Marquee was asked, without counting a pass', async () => {
		const { room: handle, upstream } = await settled();
		const before = await statusOf(handle);

		await handle.alarm();
		const after = await statusOf(handle);

		expect(upstream.datastoreReads()).toHaveLength(0);
		expect(after.lastProbeAt).toEqual(expect.any(String));
		expect(after.lastRunAt).toBe(before.lastRunAt);
		expect(after.lastCounts).toEqual(before.lastCounts);
	});

	it('throttles idle probe status writes inside 10 minutes and refreshes afterward', async () => {
		vi.useFakeTimers();
		try {
			const start = new Date('2026-01-01T00:00:00.000Z').getTime();
			vi.setSystemTime(start);
			const { room: handle } = await settled();
			const initial = (await statusOf(handle)).lastProbeAt;

			vi.setSystemTime(start + 2 * 60 * 1000);
			await handle.alarm();
			expect((await statusOf(handle)).lastProbeAt).toBe(initial);

			vi.setSystemTime(start + 11 * 60 * 1000);
			await handle.alarm();
			expect((await statusOf(handle)).lastProbeAt).not.toBe(initial);
		} finally {
			vi.useRealTimers();
		}
	});

	it('runs a full pass when the sequence moved, and records what it planned against', async () => {
		const { room: handle, values, upstream } = await settled();
		upstream.sequence.value = 7;

		await handle.alarm();

		expect(upstream.datastoreMetas()).toHaveLength(1);
		expect(libraryReads(upstream.asked).length).toBeGreaterThan(0);
		expect(values.get('sequence')).toBe(7);
		expect(await statusOf(handle)).toMatchObject({ lastCounts: { applied: 1 } });
	});

	// A changed watermark that the pass could not act on stays changed: the next probe tries again.
	it('keeps the watermark when the pass fails', async () => {
		const { room: handle, values, upstream } = await settled();
		const before = values.get('sequence');
		upstream.sequence.value = 9;
		vi.stubGlobal('fetch', () => Promise.resolve(new Response('Not found', { status: 500 })));

		await handle.alarm();

		expect(values.get('sequence')).toBe(before);
		expect(await statusOf(handle)).toMatchObject({ consecutiveFailures: 1 });
	});

	// A Stremio event never moves Marquee's watermark, so the probe would find nothing to do. The
	// nudge is the stronger signal and has to win, even inside the probe window.
	it('runs a pass on a nudge even though the sequence has not moved', async () => {
		const { room: handle, upstream } = await settled();

		await handle.nudge();
		await handle.alarm();

		expect(upstream.datastoreMetas()).toHaveLength(1);
		expect(libraryReads(upstream.asked).length).toBeGreaterThan(0);
	});

	// A probe that cannot reach Marquee is a transient, like any other answer that is not a 401.
	it('backs off a probe that failed, without calling the token dead', async () => {
		const marquee = vi.fn(
			async () =>
				new Response('blocked', {
					status: 403,
					headers: { 'cf-ray': '9ae3b0f2dae1e3a1-CDG', server: 'cloudflare' }
				})
		);
		// The probe is the first thing an alarm does, so a broken binding fails it, not a pass.
		const broken = room({ marquee: { fetch: marquee } as unknown as Fetcher });

		await broken.room.alarm();

		expect((await readBridge(broken.kv, HANDLE))?.authFailedAt).toBeUndefined();
		expect(await statusOf(broken.room)).toMatchObject({
			blocked: null,
			consecutiveFailures: 1
		});
		// Still retried on the backoff, and on a schedule the probe interval does not shorten.
		expect(broken.armed()).toBeLessThanOrEqual(Date.now() + BACKOFF_BASE_MS + 1_000);

		await broken.room.alarm();
		expect(await statusOf(broken.room)).toMatchObject({ consecutiveFailures: 2 });
	});

	// A rejected token never heals by being retried, and the probe answers 401 like the rest.
	it('blocks the handle when the probe is answered 401', async () => {
		const marquee = vi.fn(async () => new Response('nope', { status: 401 }));
		const broken = room({ marquee: { fetch: marquee } as unknown as Fetcher });

		await broken.room.alarm();

		expect((await readBridge(broken.kv, HANDLE))?.authFailedAt).toEqual(expect.any(String));
		await broken.room.alarm();
		expect(await statusOf(broken.room)).toMatchObject({ blocked: 'auth-failed' });
		expect(marquee).toHaveBeenCalledTimes(1);
	});
});

describe('a dry run', () => {
	/** Every request the room made, so "nothing was written" is asserted rather than assumed. */
	function recording() {
		const calls: { url: string; method: string }[] = [];
		const inner = upstreams();

		const recorded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = input instanceof Request ? input.url : String(input);
			calls.push({ url, method: init?.method ?? 'GET' });
			return inner.fetch(input, init);
		};

		return { calls, fetch: recorded, marquee: { fetch: recorded } as unknown as Fetcher };
	}

	it('reads, writes neither side, and records no agreement', async () => {
		const { calls, fetch, marquee } = recording();
		const { room: handle, values } = room({ dryRun: '1', marquee });
		vi.stubGlobal('fetch', fetch);

		await handle.alarm();

		expect(calls.some(({ url }) => url.endsWith('/datastorePut'))).toBe(false);
		expect(
			calls.some(({ url, method }) => url.endsWith('/api/v1/library') && method === 'POST')
		).toBe(false);
		// The one that matters: recording agreement for writes that never went out would make the next
		// real pass believe they had been made.
		expect(values.has('snapshot:meta')).toBe(false);
		// The map of what was read is not an agreement, so it is recorded — and a preview dry run is how
		// the delta channel gets exercised at all.
		expect(values.has('stremio-index:meta')).toBe(true);
	});

	it('records the plan it would have applied', async () => {
		const upstream = upstreams();
		const { room: handle, values } = room({ dryRun: '1', marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(values.get('status')).toMatchObject({
			lastCounts: { applied: 1, conflicted: 0, skipped: 0 },
			lastPlan: {
				puts: [],
				commands: [
					{
						type: 'show',
						id: SERIES,
						removed: false,
						episodes: [{ season: 1, episode: 1, watched: true }]
					}
				]
			},
			// Nothing landed, so the timestamp that means "written" does not move.
			lastAppliedAt: null
		});
	});

	it('re-arms on the probe interval, and shows the plan through the status route', async () => {
		const upstream = upstreams();
		const { room: handle, armed } = room({ dryRun: '1', marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(armed()).toBeGreaterThanOrEqual(Date.now() + PROBE_INTERVAL_MS - 1_000);

		const status = await handle.fetch(new Request('https://bridge.test/status'));
		expect(await status.json()).toMatchObject({ lastCounts: { applied: 1 } });
	});

	// Only `'1'` arms the switch: an unset var or an explicit `'0'` is a pass that writes.
	it.each([[undefined], ['0']])('applies when DRY_RUN is %o', async (dryRun) => {
		const { calls, fetch, marquee } = recording();
		const { room: handle, values } = room({ dryRun, marquee });
		vi.stubGlobal('fetch', fetch);

		await handle.alarm();

		expect(
			calls.some(({ url, method }) => url.endsWith('/api/v1/library') && method === 'POST')
		).toBe(true);
		expect(values.has('snapshot:meta')).toBe(true);
	});
});

describe('the status route', () => {
	it('answers the stored status, and nothing else', async () => {
		const { room: handle } = room();

		const status = await handle.fetch(new Request(`https://bridge.test/status`));
		const elsewhere = await handle.fetch(new Request(`https://bridge.test/other`));

		expect(await status.json()).toMatchObject({ lastCounts: null, consecutiveFailures: 0 });
		expect(elsewhere.status).toBe(404);
	});
});

describe('the change index', () => {
	// The whole point of keeping it: the next pass asks Stremio what moved rather than reading the
	// library, and the map it reads back is the one the pass before it wrote.
	it('makes the next pass a delta, through storage', async () => {
		const upstream = upstreams();
		const { room: handle, values } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();
		expect(values.has('stremio-index:meta')).toBe(true);

		// Only what the second pass does is under test here.
		upstream.account.requests.length = 0;
		await handle.nudge();
		await handle.alarm();

		expect(upstream.account.requests.map(({ url }) => url)).toEqual([`${API}/datastoreMeta`]);
	});

	// A map that cannot be read is a full pull: a delta computed against one would record agreement
	// for every item it never fetched, and the next pass would skip them for ever.
	it('reads the whole library when the stored map is not one it can read', async () => {
		const upstream = upstreams();
		const { room: handle, values } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();
		values.set('stremio-index:meta', { version: 2, chunks: 'nope' });

		upstream.account.requests.length = 0;
		await handle.nudge();
		await handle.alarm();

		expect(upstream.account.requests).toEqual([
			{
				url: `${API}/datastoreMeta`,
				body: { authKey: record.stremioAuthKey, collection: 'libraryItem' }
			},
			{
				url: `${API}/datastoreGet`,
				body: { authKey: record.stremioAuthKey, collection: 'libraryItem', all: true }
			}
		]);
	});

	it('reads the whole library when the stored map is a legacy v1 record', async () => {
		const upstream = upstreams();
		const { room: handle, values } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();
		values.set('stremio-index:meta', { version: 1, chunks: 1 });

		upstream.account.requests.length = 0;
		await handle.alarm();

		expect(upstream.account.requests).toEqual([
			{
				url: `${API}/datastoreMeta`,
				body: { authKey: record.stremioAuthKey, collection: 'libraryItem' }
			},
			{
				url: `${API}/datastoreGet`,
				body: { authKey: record.stremioAuthKey, collection: 'libraryItem', all: true }
			}
		]);
	});
});

/** Marquee tracking a movie, which is the one direction a pass can create from. */
const tracked = (id: string): LibraryEntry => ({
	imdbId: id,
	tracking: { mediaId: `media-${id}`, status: 'want_to_watch', removed: false },
	media: { id: `media-${id}`, type: 'movie' },
	episodes: null
});

/** The misses a pass has recorded, as a handle that has run one would read them back. */
const freshMisses = (ids: string[]) => ({
	version: 1,
	items: Object.fromEntries(ids.map((id) => [id, { at: new Date().toISOString() }]))
});

describe('a title the catalogue does not carry', () => {
	const MISSING = 'tt10466872';
	const CARRIED = 'tt0133093';

	// The memory itself: a title Cinemeta answered 404 for costs one look-up ever, because the answer
	// survives in the room's own storage and the next pass reads it back instead of asking.
	it('records the miss, and asks the catalogue nothing on the next pass', async () => {
		const upstream = upstreams({ items: [], entries: [tracked(MISSING)] });
		const { room: handle, values } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(upstream.catalogue.requests).toEqual([`${CATALOGUE}/meta/movie/${MISSING}.json`]);
		expect(values.get('catalogue-misses')).toMatchObject({ version: 1 });
		expect(await statusOf(handle)).toMatchObject({ lastCounts: { created: 0, skipped: 1 } });

		upstream.catalogue.requests.length = 0;
		await handle.nudge();
		await handle.alarm();

		expect(upstream.catalogue.requests).toEqual([]);
		expect(await statusOf(handle)).toMatchObject({ lastCounts: { created: 0, skipped: 1 } });
	});

	// An optimisation, so a value it cannot read means "ask again": the pass runs either way.
	it('treats a miss store it cannot read as empty', async () => {
		const upstream = upstreams({ items: [], entries: [tracked(CARRIED)], movies: [CARRIED] });
		const { room: handle, values } = room({ marquee: upstream.marquee });
		values.set('catalogue-misses', { version: 1, items: 'nope' });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(upstream.catalogue.requests).toEqual([`${CATALOGUE}/meta/movie/${CARRIED}.json`]);
		expect(await statusOf(handle)).toMatchObject({ lastCounts: { created: 1 } });
	});

	// Ten unaskable titles cost nothing, so the pass that only has a create left behind them is
	// complete — and the room re-arms at the probe interval instead of following itself on every
	// nudge window for a title Cinemeta will never answer for.
	it('is complete once the misses cost no request, so the room re-arms on the probe interval', async () => {
		const unaskable = Array.from(
			{ length: CATALOGUE_LOOKUPS_MAX },
			(_, index) => `tt${90_000_000 + index}`
		);
		const upstream = upstreams({
			items: [],
			entries: [...unaskable, CARRIED].map(tracked),
			movies: [CARRIED]
		});
		const { room: handle, values, armed } = room({ marquee: upstream.marquee });
		values.set('catalogue-misses', freshMisses(unaskable));
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(upstream.catalogue.requests).toEqual([`${CATALOGUE}/meta/movie/${CARRIED}.json`]);
		expect(await statusOf(handle)).toMatchObject({
			lastCounts: { created: 1, skipped: unaskable.length },
			consecutiveFailures: 0
		});
		expect(armed()).toBeGreaterThanOrEqual(Date.now() + PROBE_INTERVAL_MS - 1_000);
	});
});

describe('the snapshot', () => {
	it('round-trips the agreement it is given', async () => {
		const { storage, values } = fakeStorage();
		const snapshot: Snapshot = { [SERIES]: { removed: false, watched: [KEYS[0]] } };

		await writeSnapshot(storage, snapshot);

		expect(await readSnapshot(storage)).toEqual(snapshot);
		expect(values.has('snapshot:meta')).toBe(true);
	});

	it('shards large snapshots across multiple chunks and cleans up stale trailing chunks', async () => {
		const { storage, values } = fakeStorage();
		const big: Snapshot = Object.fromEntries(
			Array.from({ length: 450 }, (_, i) => [
				`tt${10_000_000 + i}`,
				{ removed: false, watched: [] }
			])
		);

		await writeSnapshot(storage, big);
		expect(await readSnapshot(storage)).toEqual(big);
		expect(values.get('snapshot:meta')).toEqual({ version: 1, chunks: 3 });
		expect(values.has('snapshot:chunk:2')).toBe(true);

		const small: Snapshot = { [SERIES]: { removed: false, watched: [KEYS[0]] } };
		await writeSnapshot(storage, small);
		expect(await readSnapshot(storage)).toEqual(small);
		expect(values.get('snapshot:meta')).toEqual({ version: 1, chunks: 1 });
		expect(values.has('snapshot:chunk:1')).toBe(false);
		expect(values.has('snapshot:chunk:2')).toBe(false);
	});

	it('reads a legacy single-key snapshot seamlessly', async () => {
		const { storage, values } = fakeStorage();
		const snapshot: Snapshot = { [SERIES]: { removed: false, watched: [KEYS[0]] } };
		values.set('snapshot', { version: 1, items: snapshot });

		expect(await readSnapshot(storage)).toEqual(snapshot);
	});

	it('reads a handle that has never recorded one as empty', async () => {
		expect(await readSnapshot(fakeStorage().storage)).toEqual({});
	});

	it('chunks ordering deletes at 128 keys when dropping >128 stale orderings', async () => {
		const ids = Array.from({ length: 130 }, (_, i) => `tt${80_000_000 + i}`);
		const items = ids.map((id) => {
			const keys = [`${id}:1:1`, `${id}:1:2`];
			const base = libraryItem({ _id: id, name: id, type: 'series' });
			return {
				...base,
				state: {
					...base.state,
					video_id: keys[0],
					watched: watchedBitfield(keys).encode([keys[0]])
				}
			};
		});
		const upstream = upstreams({ items, entries: [] });
		const { room: handle, storage, values } = room({ marquee: upstream.marquee });
		for (const id of ids) values.set(`ordering:${id}`, [`${id}:1:1`]);
		const deleteSpy = vi.spyOn(storage, 'delete');
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		const orderingDeletes = deleteSpy.mock.calls.filter(
			([arg]) => Array.isArray(arg) && arg.some((k) => String(k).startsWith('ordering:'))
		);
		expect(orderingDeletes.length).toBeGreaterThanOrEqual(2);
		for (const [arg] of orderingDeletes) expect((arg as string[]).length).toBeLessThanOrEqual(128);
		expect(values.has(`ordering:${ids[129]}`)).toBe(false);
	});
});

describe('inbound queue serialization', () => {
	it('serializes deliverInbound behind an active alarm and drops retries older than lastRunAt', async () => {
		let releaseAlarm!: () => void;
		const alarmPaused = new Promise<void>((resolve) => {
			releaseAlarm = resolve;
		});
		let hitSyncState!: () => void;
		const inAlarm = new Promise<void>((resolve) => {
			hitSyncState = resolve;
		});

		const order: string[] = [];
		let firstCall = true;
		const upstream = upstreams({
			onCall: async () => {
				if (firstCall) {
					firstCall = false;
					hitSyncState();
					await alarmPaused;
					order.push('alarm-finished-call');
				} else {
					order.push('followup-call');
				}
			}
		});
		const { room: handle, values } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		const alarmDone = handle.alarm().then(() => order.push('alarm-done'));
		await inAlarm;

		const inboundPromise = handle
			.deliverInbound({
				handle: HANDLE,
				pairedAt: record.createdAt,
				type: 'movie',
				id: 'tt0133093',
				action: 'watched',
				videoIds: [],
				receivedAt: new Date(Date.now() + 60_000).toISOString()
			})
			.then((outcome) => {
				order.push(`inbound-${outcome}`);
				return outcome;
			});

		// Queue deliverInbound behind the mutex before letting alarm proceed.
		await Promise.resolve();
		await Promise.resolve();
		expect(order).toEqual([]);

		releaseAlarm();
		await alarmDone;
		expect(await inboundPromise).toBe('ack');

		// Alarm finished completely before deliverInbound entered and ran.
		const alarmDoneIdx = order.indexOf('alarm-done');
		const inboundAckIdx = order.indexOf('inbound-ack');
		expect(alarmDoneIdx).toBeGreaterThanOrEqual(0);
		expect(inboundAckIdx).toBeGreaterThan(alarmDoneIdx);
		expect(values.get('force-pass')).toBe(true);

		// A delayed retry whose receivedAt predates lastRunAt is acked without mutating Marquee.
		const postCountBefore = upstream.asked.filter((c) => c.method === 'POST').length;
		const staleOutcome = await handle.deliverInbound({
			handle: HANDLE,
			pairedAt: record.createdAt,
			type: 'movie',
			id: 'tt0133093',
			action: 'unwatched',
			videoIds: [],
			receivedAt: '2020-01-01T00:00:00.000Z'
		});
		expect(staleOutcome).toBe('ack');
		expect(upstream.asked.filter((c) => c.method === 'POST')).toHaveLength(postCountBefore);
	});
});

describe('integration reporting and sync-now', () => {
	it('reports runs with a truncated non-secret instanceId and never sends the full handle', async () => {
		const upstream = upstreams();
		const { room: handle } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(upstream.reports).toHaveLength(1);
		expect(upstream.reports[0]).toMatchObject({
			provider: 'stremio',
			instanceId: HANDLE.slice(0, 12),
			status: 'ok',
			createdAt: record.createdAt
		});
		expect(JSON.stringify(upstream.reports[0])).not.toContain(HANDLE);
	});

	it('does not send reports during a dry run', async () => {
		const upstream = upstreams();
		const { room: handle } = room({ dryRun: '1', marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(upstream.reports).toHaveLength(0);
	});

	it('does not fail the alarm or increment failures when reporting throws', async () => {
		const upstream = upstreams({
			onReport: () => new Response('down', { status: 500 })
		});
		const { room: handle } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(await statusOf(handle)).toMatchObject({
			consecutiveFailures: 0,
			lastError: null
		});
	});

	it('triggers a pass when syncRequestedAt advances and records it so the next probe skips', async () => {
		const upstream = upstreams();
		const { room: handle, values } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();
		upstream.asked.length = 0;
		upstream.syncRequestedAt.value = 1700000000000;

		await handle.alarm();
		expect(upstream.asked.some((c) => c.path === '/api/v1/library')).toBe(true);
		expect(values.get('last-sync-request')).toBe(1700000000000);

		upstream.asked.length = 0;
		await handle.alarm();
		expect(upstream.asked).toEqual([{ path: '/api/v1/sync-state', method: 'GET' }]);
	});

	it('reports on throttled idle probe refreshes and errors', async () => {
		vi.useFakeTimers();
		try {
			const start = new Date('2026-01-01T00:00:00.000Z').getTime();
			vi.setSystemTime(start);
			const upstream = upstreams();
			const { room: handle } = room({ marquee: upstream.marquee });
			vi.stubGlobal('fetch', upstream.fetch);

			await handle.alarm();
			upstream.reports.length = 0;

			// Inside 10-minute throttle window: no report on idle probe.
			vi.setSystemTime(start + 2 * 60 * 1000);
			await handle.alarm();
			expect(upstream.reports).toHaveLength(0);

			// Past 10-minute throttle window: status refreshed and reported, omitting `conflicts`.
			vi.setSystemTime(start + 11 * 60 * 1000);
			await handle.alarm();
			expect(upstream.reports).toHaveLength(1);
			expect(upstream.reports[0]).toMatchObject({ status: 'ok' });
			expect(upstream.reports[0]).not.toHaveProperty('conflicts');

			// Error path reports status: 'error' and omits `conflicts`.
			upstream.reports.length = 0;
			vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : String(input));
				if (url.pathname.endsWith('/datastoreMeta')) return new Response('boom', { status: 500 });
				return upstream.fetch(input, init);
			});
			await handle.alarm();
			expect(upstream.reports).toHaveLength(1);
			expect(upstream.reports[0]).toMatchObject({ status: 'error' });
			expect(upstream.reports[0]).not.toHaveProperty('conflicts');
		} finally {
			vi.useRealTimers();
		}
	});

	it('deduplicates repeated conflict activity while keeping active conflicts current', async () => {
		const corruptItem: LibraryItem = {
			...libraryItem({ _id: SERIES, name: 'Breaking Bad', type: 'series' }),
			state: { video_id: KEYS[0], watched: `${KEYS[0]}:2:not-valid-base64!` }
		};
		const upstream = upstreams({ items: [corruptItem] });
		const { room: handle, values } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		// First run: reports conflict in both `conflicts` and `activity`.
		await handle.alarm();
		expect(upstream.reports).toHaveLength(1);
		expect(upstream.reports[0]).toMatchObject({
			conflicts: [{ id: SERIES, reason: 'unreadable-watched' }],
			activity: [
				{ direction: 'out', action: 'conflict', externalId: SERIES, detail: 'unreadable-watched' }
			]
		});
		expect(values.get('reported-conflicts')).toEqual([`${SERIES}:unreadable-watched`]);

		// Second run with the same ongoing conflict: still reports `conflicts`, omits duplicate activity.
		await handle.nudge();
		await handle.alarm();
		expect(upstream.reports).toHaveLength(2);
		expect(upstream.reports[1]).toMatchObject({
			conflicts: [{ id: SERIES, reason: 'unreadable-watched' }],
			activity: []
		});

		// Once resolved, `reported-conflicts` clears so a future recurrence is logged again.
		await upstream.account.fetch(`${API}/datastorePut`, {
			method: 'POST',
			body: JSON.stringify({
				authKey: record.stremioAuthKey,
				collection: 'libraryItem',
				changes: [
					{
						...corruptItem,
						_mtime: '2026-01-02T00:00:00.000Z',
						state: { video_id: KEYS[0], watched: '' }
					}
				]
			})
		});
		await handle.nudge();
		await handle.alarm();
		expect(values.has('reported-conflicts')).toBe(false);

		await upstream.account.fetch(`${API}/datastorePut`, {
			method: 'POST',
			body: JSON.stringify({
				authKey: record.stremioAuthKey,
				collection: 'libraryItem',
				changes: [{ ...corruptItem, _mtime: '2026-01-03T00:00:00.000Z' }]
			})
		});
		await handle.nudge();
		await handle.alarm();
		expect(upstream.reports[3]).toMatchObject({
			conflicts: [{ id: SERIES, reason: 'unreadable-watched' }],
			activity: [
				{ direction: 'out', action: 'conflict', externalId: SERIES, detail: 'unreadable-watched' }
			]
		});
	});

	it('settles on a cheap probe when Stremio returns non-core item types or missing booleans', async () => {
		const otherItem = {
			_id: 'tt-other-item',
			name: 'Custom Addon Item',
			type: 'other',
			_mtime: '2024-01-01T00:00:00.000Z',
			state: { video_id: 'tt-other-item', watched: '' }
		} as unknown as LibraryItem;
		const upstream = upstreams({
			items: [libraryItem({ _id: 'tt0133093', name: 'The Matrix', type: 'movie' }), otherItem]
		});
		const { room: handle } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();
		expect(upstream.datastoreReads()).toHaveLength(1);
		expect(
			upstream.asked.filter(({ path, method }) => path === '/api/v1/library' && method === 'GET')
		).toHaveLength(1);

		upstream.asked.length = 0;
		await handle.alarm();

		expect(upstream.datastoreMetas()).toHaveLength(2);
		expect(upstream.datastoreReads()).toHaveLength(1);
		expect(
			upstream.asked.filter(({ path, method }) => path === '/api/v1/library' && method === 'GET')
		).toHaveLength(0);
	});

	it('settles on a cheap probe when datastoreMeta contains a ghost id omitted by datastoreGet', async () => {
		const upstream = upstreams({
			items: [libraryItem({ _id: 'tt0133093', name: 'The Matrix', type: 'movie' })]
		});
		const { room: handle } = room({ marquee: upstream.marquee });
		let ghostMtime = Date.parse('2024-01-01T00:00:00.000Z');
		vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname.endsWith('/datastoreMeta')) {
				const res = await upstream.fetch(input, init);
				const json = (await res.json()) as { result: [string, number][] };
				return Response.json({ result: [...json.result, ['tt-ghost', ghostMtime]] });
			}
			return upstream.fetch(input, init);
		});

		await handle.alarm();
		expect(upstream.datastoreReads()).toHaveLength(1);
		expect(
			upstream.asked.filter(({ path, method }) => path === '/api/v1/library' && method === 'GET')
		).toHaveLength(1);

		// Unchanged datastoreMeta (including ghost id) must settle as a probe instead of looping.
		upstream.asked.length = 0;
		await handle.alarm();
		expect(upstream.datastoreReads()).toHaveLength(1);
		expect(
			upstream.asked.filter(({ path, method }) => path === '/api/v1/library' && method === 'GET')
		).toHaveLength(0);

		// A real change to datastoreMeta still triggers a pass.
		ghostMtime += 1000;
		await handle.alarm();
		expect(
			upstream.asked.filter(({ path, method }) => path === '/api/v1/library' && method === 'GET')
		).toHaveLength(1);
	});

	it('updates the meta digest with post-put mtimes so the next alarm settles as a probe', async () => {
		const MOVIE = 'tt1160419';
		const futureMtime = '2027-01-15T12:00:00.000Z';
		const watchedAtMs = Date.UTC(2026, 6, 25, 10, 59, 3, 811);
		const upstream = upstreams({
			items: [
				libraryItem({
					_id: MOVIE,
					name: 'Dune',
					type: 'movie',
					temp: true,
					_mtime: futureMtime,
					state: { watched: [MOVIE], lastWatched: '' }
				})
			],
			entries: [
				{
					imdbId: MOVIE,
					tracking: {
						mediaId: 'dune-id',
						status: 'completed',
						removed: false,
						statusUpdatedAt: watchedAtMs
					},
					media: { id: 'dune-id', type: 'movie' },
					episodes: null
				}
			]
		});
		const { room: handle, values } = room({ marquee: upstream.marquee });
		await writeSnapshot(
			{
				get: async (k: string) => values.get(k),
				put: async (entries: Record<string, unknown>) => {
					for (const [k, v] of Object.entries(entries)) values.set(k, v);
				},
				delete: async (keys: string[]) => {
					for (const k of keys) values.delete(k);
				}
			} as unknown as DurableObjectStorage,
			{ [MOVIE]: { removed: false, watched: [MOVIE] } }
		);
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		const puts = upstream.account.requests.filter((one) => /datastorePut$/.test(one.url));
		expect(puts).toHaveLength(1);
		const putItem = (puts[0]!.body.changes as LibraryItem[])[0]!;
		expect(putItem.temp).toBe(false);
		expect(Date.parse(putItem._mtime ?? '')).toBeGreaterThan(Date.parse(futureMtime));
		expect(putItem.state.lastWatched).toBe(new Date(watchedAtMs).toISOString());

		// Immediately following alarm must settle on a cheap probe with zero reads or library GETs.
		upstream.asked.length = 0;
		const readsBefore = upstream.datastoreReads().length;
		const metasBefore = upstream.datastoreMetas().length;
		await handle.alarm();

		expect(upstream.datastoreMetas().length).toBe(metasBefore + 1);
		expect(upstream.datastoreReads().length).toBe(readsBefore);
		expect(
			upstream.asked.filter(({ path, method }) => path === '/api/v1/library' && method === 'GET')
		).toHaveLength(0);
	});
});
