import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { createTestApi, type TestApi } from '#lib/testing/http.js';
import { createTestDb } from '#lib/server/db/test-db.js';
import { episodeWatches, events as eventsTable, users } from '#lib/server/db/schema.js';
import {
	tmdbMediaId,
	type EventEnvelope,
	type EventPayloadMap,
	type SyncEventType
} from '#lib/sync/events.js';
import type { SyncRequest, SyncResponse } from '#lib/sync/protocol.js';
import { POST } from './+server';

type Db = ReturnType<typeof createTestDb>;
type PostEvent = Parameters<typeof POST>[0];

const USER = 'user-1';
const DEVICE = '11111111-1111-1111-1111-111111111111';
const MID = tmdbMediaId('movie', 603);

let uuidCounter = 0;
function nextUuid(): string {
	uuidCounter += 1;
	return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, '0')}`;
}

function ev<T extends SyncEventType>(
	type: T,
	payload: EventPayloadMap[T],
	clock: number,
	deviceId = DEVICE
): EventEnvelope<T> {
	return {
		id: nextUuid(),
		type,
		entityId: MID,
		payload,
		deviceId,
		clientCreatedAt: clock,
		schemaVersion: 1
	};
}

function reqEvent(db: Db | undefined, user: { id: string } | null, body: unknown): PostEvent {
	return { locals: { db, user }, request: { json: async () => body } } as unknown as PostEvent;
}

async function post(event: PostEvent): Promise<SyncResponse> {
	const res = await POST(event);
	return (await res.json()) as SyncResponse;
}

async function thrownBy(run: () => unknown): Promise<{ status: number }> {
	try {
		await run();
		throw new Error('expected POST to throw');
	} catch (err) {
		return err as { status: number };
	}
}

let db: Db;
beforeEach(async () => {
	db = createTestDb();
	await db.insert(users).values({ id: USER, email: 'u1@x.com', status: 'enabled' });
});

describe('POST /api/sync guards', () => {
	it('401 without a user', async () => {
		const err = await thrownBy(() =>
			POST(reqEvent(db, null, { deviceId: DEVICE, cursor: 0, events: [] }))
		);
		expect(isHttpError(err)).toBe(true);
		expect(err.status).toBe(401);
	});

	it('503 without a db', async () => {
		const err = await thrownBy(() =>
			POST(reqEvent(undefined, { id: USER }, { deviceId: DEVICE, cursor: 0, events: [] }))
		);
		expect(err.status).toBe(503);
	});

	it('400 problem+json on a malformed event, collecting field errors', async () => {
		const res = await POST(
			reqEvent(db, { id: USER }, { deviceId: DEVICE, cursor: 0, events: [{ type: 'nope' }] })
		);
		expect(res.status).toBe(400);
		expect(res.headers.get('content-type')).toContain('application/problem+json');
		const body = (await res.json()) as { status: number; errors: { field: string }[] };
		expect(body.status).toBe(400);
		expect(body.errors.length).toBeGreaterThan(0);
	});
});

describe('POST /api/sync event origin', () => {
	it('records the session surface and no API token', async () => {
		await post(
			reqEvent(
				db,
				{ id: USER },
				{
					deviceId: DEVICE,
					cursor: 0,
					events: [ev('tracking.added', { status: 'watching' }, 100)]
				}
			)
		);

		const [row] = await db.select().from(eventsTable);
		expect(row).toMatchObject({ origin: 'app', apiTokenId: null });
	});

	it('ignores an origin the client declares in the body', async () => {
		const forged = {
			...ev('tracking.added', { status: 'watching' }, 100),
			origin: 'api',
			apiTokenId: 'forged-token'
		};
		await post(reqEvent(db, { id: USER }, { deviceId: DEVICE, cursor: 0, events: [forged] }));

		const [row] = await db.select().from(eventsTable);
		expect(row).toMatchObject({ origin: 'app', apiTokenId: null });
	});
});

describe('POST /api/sync push + pull', () => {
	it('persists a push and assigns monotonic sequence from 1', async () => {
		const body: SyncRequest = {
			deviceId: DEVICE,
			cursor: 0,
			events: [ev('tracking.added', { status: 'watching' }, 100)]
		};
		const res = await post(reqEvent(db, { id: USER }, body));
		expect(res.applied).toHaveLength(1);
		expect(res.events).toHaveLength(1);
		expect(res.events[0].sequence).toBe(1);
		expect(res.cursor).toBe(1);
		expect(res.hasMore).toBe(false);
	});

	it('dedupes by event id across requests', async () => {
		const e = ev('tracking.status_changed', { status: 'watching' }, 100);
		await post(reqEvent(db, { id: USER }, { deviceId: DEVICE, cursor: 0, events: [e] }));
		const res = await post(
			reqEvent(db, { id: USER }, { deviceId: DEVICE, cursor: 0, events: [e] })
		);
		expect(res.applied).toContain(e.id); // still acknowledged
		expect(await db.select().from(eventsTable)).toHaveLength(1); // but not duplicated
		expect(res.events).toHaveLength(1);
	});

	it('paginates the pull and reports hasMore', async () => {
		const many: EventEnvelope[] = [];
		for (let i = 1; i <= 501; i++) {
			many.push(ev('episode.watched', { season: 1, episode: i }, 1000 + i));
		}
		const first = await post(
			reqEvent(db, { id: USER }, { deviceId: DEVICE, cursor: 0, events: many })
		);
		expect(first.events).toHaveLength(500);
		expect(first.hasMore).toBe(true);
		expect(first.cursor).toBe(500);

		const second = await post(
			reqEvent(db, { id: USER }, { deviceId: DEVICE, cursor: first.cursor, events: [] })
		);
		expect(second.events).toHaveLength(1);
		expect(second.hasMore).toBe(false);
		expect(second.cursor).toBe(501);
	});

	it('resolves a two-device conflict by last-write-wins', async () => {
		const a = ev(
			'tracking.status_changed',
			{ status: 'watching' },
			100,
			'11111111-1111-1111-1111-111111111111'
		);
		const b = ev(
			'tracking.status_changed',
			{ status: 'completed' },
			200,
			'22222222-2222-2222-2222-222222222222'
		);
		await post(reqEvent(db, { id: USER }, { deviceId: a.deviceId, cursor: 0, events: [a] }));
		await post(reqEvent(db, { id: USER }, { deviceId: b.deviceId, cursor: 0, events: [b] }));
		const rows = await db.select().from(eventsTable);
		expect(rows).toHaveLength(2);
		const { tracking } = await import('#lib/server/db/schema.js');
		const [t] = await db.select().from(tracking);
		expect(t.status).toBe('completed');
	});
});

describe('POST /api/sync event budget', () => {
	let api: TestApi;
	// Each test starts two hours later than the last, so charges from one test have aged out of both
	// windows before the next begins — the budget maps are module state, like the request window's.
	let clock = Date.UTC(2026, 0, 1);

	beforeEach(async () => {
		clock += 2 * 3_600_000;
		vi.useFakeTimers();
		vi.setSystemTime(clock);
		api = await createTestApi();
	});
	afterEach(() => vi.useRealTimers());

	function watched(count: number, firstEpisode = 1, deviceId = DEVICE): EventEnvelope[] {
		return Array.from({ length: count }, (_, i) =>
			ev('episode.watched', { season: 1, episode: firstEpisode + i }, 1_000 + i, deviceId)
		);
	}

	function push(userId: string, events: EventEnvelope[], deviceId = DEVICE): Promise<Response> {
		return api.call(POST, {
			path: '/api/sync',
			method: 'POST',
			user: { id: userId },
			body: { deviceId, cursor: 0, events } satisfies SyncRequest
		});
	}

	it('passes a full SYNC_MAX_PUSH push', async () => {
		const res = await push(api.alice.id, watched(1_000));
		expect(res.status).toBe(200);
		expect(((await res.json()) as SyncResponse).applied).toHaveLength(1_000);
	});

	it('passes two full pushes in the same minute', async () => {
		expect((await push(api.alice.id, watched(1_000))).status).toBe(200);
		expect((await push(api.alice.id, watched(1_000))).status).toBe(200);
	});

	it('rejects the push that exceeds 2,000 events in a minute, writing nothing', async () => {
		expect((await push(api.alice.id, watched(1_000))).status).toBe(200);
		vi.setSystemTime(clock + 1_000);
		expect((await push(api.alice.id, watched(1_000))).status).toBe(200);
		vi.setSystemTime(clock + 2_000);

		const rejected = watched(10, 9_001);
		const res = await push(api.alice.id, rejected);
		expect(res.status).toBe(429);
		expect(res.headers.get('content-type')).toContain('application/problem+json');
		const retryAfter = Number(res.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThan(0);
		expect(retryAfter).toBeLessThanOrEqual(60);

		// Nothing from the rejected batch reached the log or the projection: no partial apply.
		const stored = await api.db.select({ id: eventsTable.id }).from(eventsTable);
		expect(stored).toHaveLength(2_000);
		const rejectedIds = new Set(rejected.map((e) => e.id));
		expect(stored.some((row) => rejectedIds.has(row.id))).toBe(false);
		const watches = await api.db.select().from(episodeWatches);
		expect(watches.some((row) => row.episode > 9_000)).toBe(false);
	});

	it('does not share a bucket between users', async () => {
		expect((await push(api.alice.id, watched(1_000))).status).toBe(200);
		expect((await push(api.alice.id, watched(1_000))).status).toBe(200);
		expect((await push(api.bob.id, watched(1_000))).status).toBe(200);
		expect((await push(api.alice.id, watched(1, 9_001))).status).toBe(429);
	});

	it('counts a rotated deviceId against the same user budget', async () => {
		const [a, b, c] = [
			'11111111-1111-1111-1111-111111111111',
			'22222222-2222-2222-2222-222222222222',
			'33333333-3333-3333-3333-333333333333'
		];
		expect((await push(api.alice.id, watched(1_000, 1, a), a)).status).toBe(200);
		expect((await push(api.alice.id, watched(1_000, 1, b), b)).status).toBe(200);
		expect((await push(api.alice.id, watched(1, 9_001, c), c)).status).toBe(429);
	});

	it('rejects on the hourly budget while the minute budget has room', async () => {
		// The same 1,000-event batch replayed every 61s: dedupe makes the replays cheap, and the charge
		// is still 1,000 each time, so 20 replays reach the hourly ceiling without ever reaching 2,000
		// events in one minute.
		const batch = watched(1_000);
		for (let i = 0; i < 20; i++) {
			vi.setSystemTime(clock + i * 61_000);
			expect((await push(api.alice.id, batch)).status).toBe(200);
		}

		vi.setSystemTime(clock + 20 * 61_000);
		const res = await push(api.alice.id, batch);
		expect(res.status).toBe(429);
		// Only the hourly window can ask for more than a minute: the minute window held one push.
		expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(60);
	});
});
