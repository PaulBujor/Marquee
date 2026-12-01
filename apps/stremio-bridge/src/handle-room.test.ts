import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeRecord } from './bridges';
import { readBridge } from './bridges';
import { HandleRoom, readSnapshot, writeSnapshot } from './handle-room';
import {
	BACKOFF_BASE_MS,
	DAILY_FLOOR_MS,
	NUDGE_MS,
	ZERO_COUNTS,
	type RoomStatus
} from './pass-schedule';
import type { Snapshot } from './reconcile';
import { cinemetaApi } from './testing/cinemeta';
import { memoryKv } from './testing/kv';
import {
	type LibraryItem,
	libraryItem,
	stremioAccountApi,
	watchedBitfield
} from './testing/stremio';

const HANDLE = 'sbr_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGH';
const SERIES = 'tt0944947';
const KEYS = [`${SERIES}:1:1`, `${SERIES}:1:2`];

const API = 'https://api.strem.io/api';
const CATALOGUE = 'https://v3-cinemeta.strem.io';
const MARQUEE = 'https://marquee.paulbujor.net';

/** The slice of `DurableObjectStorage` the room uses, over two maps. */
function fakeStorage() {
	const values = new Map<string, unknown>();
	const alarms: number[] = [];

	const storage = {
		get: async (key: string | string[]) =>
			Array.isArray(key)
				? new Map(key.filter((one) => values.has(one)).map((one) => [one, values.get(one)]))
				: values.get(key),
		put: async (key: string, value: unknown) => {
			values.set(key, value);
		},
		delete: async (key: string | string[]) => {
			for (const one of Array.isArray(key) ? key : [key]) values.delete(one);
		},
		getAlarm: async () => alarms.at(-1) ?? null,
		setAlarm: async (at: number) => {
			alarms.push(at);
		}
	};

	// SAFETY: the room reaches only the members above; the rest of DurableObjectStorage is unused.
	return { storage, values, armed: () => alarms.at(-1) ?? null } as unknown as {
		storage: DurableObjectStorage;
		values: Map<string, unknown>;
		armed: () => number | null;
	};
}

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
	options: { items?: LibraryItem[]; onCall?: (call: number) => Promise<void> | void } = {}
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
	const catalogue = cinemetaApi({ series: { [SERIES]: KEYS } });
	let calls = 0;

	const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		calls += 1;
		await options.onCall?.(calls);

		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin === new URL(API).origin) return account.fetch(input, init);
		if (url.origin === new URL(CATALOGUE).origin) return catalogue.fetch(input);

		if (url.pathname !== '/api/v1/library') return new Response('Not found', { status: 404 });

		return init?.method === 'POST'
			? Response.json({ applied: 1, unchanged: 0, failed: [] })
			: Response.json({ entries: [], nextCursor: null });
	};

	return { fetch: fetchImpl, marquee: { fetch: fetchImpl } as unknown as Fetcher };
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
	it('schedules the daily floor after a successful pass', async () => {
		const upstream = upstreams();
		const { room: handle, armed } = room({ marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(armed()).toBeGreaterThanOrEqual(Date.now() + DAILY_FLOOR_MS - 1_000);
	});

	// A nudge that lands during a pass is the echo of the very change that prompted it; pushing it
	// out to the daily floor would leave that change waiting a day.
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
});

describe('what a pass records', () => {
	// Skipping is not a pass that found nothing to do: the status has to say the handle is idle.
	it('records a skip for a handle that was never paired', async () => {
		const { room: handle, values } = room({ bridge: null });

		await handle.alarm();

		// Not a failure — there is nothing to retry — but the skip is the log's to report, because a
		// zero-count pass is otherwise indistinguishable from a pass that found nothing to do.
		expect(values.get('status')).toMatchObject({ consecutiveFailures: 0, lastError: null });
	});

	// A rejected token never heals by being retried, so the room keeps re-arming but does no work —
	// and the status has to say so, because zero counts and no error read as a healthy idle handle.
	it('records a block for a handle whose token Marquee already rejected', async () => {
		const upstream = upstreams();
		const fetch = vi.fn(upstream.fetch);
		const marquee = vi.fn(upstream.marquee.fetch);
		const { room: handle } = room({
			bridge: { ...record, authFailedAt: '2024-02-01T00:00:00.000Z' },
			marquee: { fetch: marquee } as unknown as Fetcher
		});
		vi.stubGlobal('fetch', fetch);

		await handle.alarm();

		// Neither side is read: a rejected token is not a pass that failed again.
		expect(fetch).not.toHaveBeenCalled();
		expect(marquee).not.toHaveBeenCalled();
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
		expect(values.has('snapshot')).toBe(false);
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

	it('re-arms on the daily floor, and shows the plan through the status route', async () => {
		const upstream = upstreams();
		const { room: handle, armed } = room({ dryRun: '1', marquee: upstream.marquee });
		vi.stubGlobal('fetch', upstream.fetch);

		await handle.alarm();

		expect(armed()).toBeGreaterThanOrEqual(Date.now() + DAILY_FLOOR_MS - 1_000);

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
		expect(values.has('snapshot')).toBe(true);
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

describe('the snapshot', () => {
	it('round-trips the agreement it is given', async () => {
		const { storage, values } = fakeStorage();
		const snapshot: Snapshot = { [SERIES]: { removed: false, watched: [KEYS[0]] } };

		await writeSnapshot(storage, snapshot);

		expect(await readSnapshot(storage)).toEqual(snapshot);
		expect(values.has('snapshot')).toBe(true);
	});

	it('reads a handle that has never recorded one as empty', async () => {
		expect(await readSnapshot(fakeStorage().storage)).toEqual({});
	});
});
