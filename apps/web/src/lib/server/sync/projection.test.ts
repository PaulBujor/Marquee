import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '#lib/server/db/test-db.js';
import {
	episodeWatches,
	events as eventsTable,
	media,
	tracking,
	users
} from '#lib/server/db/schema.js';
import {
	tmdbMediaId,
	trackingKey,
	type EventEnvelope,
	type EventPayloadMap,
	type SyncEventType
} from '#lib/sync/events.js';
import { applyEvents, rebuildProjection } from './projection';

type Db = ReturnType<typeof createTestDb>;

const USER = 'user-1';
const DEVICE = '11111111-1111-1111-1111-111111111111';
const MID = tmdbMediaId('movie', 603);
/** These tests replay the sync path a client's own events arrive on. */
const APP_ORIGIN = { surface: 'app' } as const;

let uuidCounter = 0;
function nextUuid(): string {
	uuidCounter += 1;
	return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, '0')}`;
}

function ev<T extends SyncEventType>(
	type: T,
	entityId: string,
	payload: EventPayloadMap[T],
	clock: number
): EventEnvelope<T> {
	return {
		id: nextUuid(),
		type,
		entityId,
		payload,
		deviceId: DEVICE,
		clientCreatedAt: clock,
		schemaVersion: 1
	};
}

async function trackingRow(db: Db) {
	const [row] = await db
		.select()
		.from(tracking)
		.where(eq(tracking.id, trackingKey(USER, MID)));
	return row;
}

let db: Db;
beforeEach(async () => {
	db = createTestDb();
	await db.insert(users).values({ id: USER, email: 'u1@x.com', status: 'enabled' });
});

describe('projectEvent via applyEvents', () => {
	it('tracking.added creates the tracking row', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'watching' }, 100)
		]);
		const t = await trackingRow(db);
		expect(t).toMatchObject({ status: 'watching', removed: false });
	});

	it('is idempotent — replaying the same event id is a no-op', async () => {
		const e = ev('tracking.added', MID, { status: 'watching' }, 100);
		await applyEvents(db, USER, APP_ORIGIN, [e]);
		const applied = await applyEvents(db, USER, APP_ORIGIN, [e]);
		expect(applied).toHaveLength(0);
		expect(await db.select().from(tracking)).toHaveLength(1);
	});

	it('collapses duplicate ids within one push, keeping projection == log', async () => {
		// Two events sharing an id: only one row can persist (composite PK), so exactly one must be projected.
		const first = ev('tracking.status_changed', MID, { status: 'watching' }, 100);
		const collidingId = {
			...first,
			payload: { status: 'completed' as const },
			clientCreatedAt: 200
		};
		const applied = await applyEvents(db, USER, APP_ORIGIN, [first, collidingId]);
		expect(applied).toHaveLength(1);
		expect(await db.select().from(eventsTable)).toHaveLength(1);
		expect((await trackingRow(db)).status).toBe('watching');
		const before = await trackingRow(db);
		await rebuildProjection(db, USER);
		expect(await trackingRow(db)).toEqual(before);
	});

	it('scopes dedup per user — a colliding id from another user is not dropped', async () => {
		const USER2 = 'user-2';
		await db.insert(users).values({ id: USER2, email: 'u2@x.com', status: 'enabled' });
		// Same event id, different users: the composite (user_id, id) PK keeps them distinct.
		const shared = ev('tracking.status_changed', MID, { status: 'watching' }, 100);
		expect(await applyEvents(db, USER, APP_ORIGIN, [shared])).toHaveLength(1);
		expect(await applyEvents(db, USER2, APP_ORIGIN, [shared])).toHaveLength(1);
		expect(await db.select().from(eventsTable)).toHaveLength(2);
	});

	it('resolves status by last-write-wins in both arrival orders', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.status_changed', MID, { status: 'completed' }, 200)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.status_changed', MID, { status: 'watching' }, 100)
		]);
		expect((await trackingRow(db)).status).toBe('completed');

		const db2 = createTestDb();
		await db2.insert(users).values({ id: USER, email: 'u1@x.com', status: 'enabled' });
		await applyEvents(db2, USER, APP_ORIGIN, [
			ev('tracking.status_changed', MID, { status: 'watching' }, 100)
		]);
		await applyEvents(db2, USER, APP_ORIGIN, [
			ev('tracking.status_changed', MID, { status: 'completed' }, 200)
		]);
		const [t2] = await db2
			.select()
			.from(tracking)
			.where(eq(tracking.id, trackingKey(USER, MID)));
		expect(t2.status).toBe('completed');
	});

	it('favorite is independent of status (per-field clocks)', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.status_changed', MID, { status: 'completed' }, 500)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.favorite_toggled', MID, { favorite: true }, 100)
		]);
		const t = await trackingRow(db);
		expect(t.status).toBe('completed');
		expect(t.favorite).toBe(true);
	});

	it('rating is an independent LWW field (and clearable)', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.status_changed', MID, { status: 'watching' }, 500)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [ev('tracking.rated', MID, { rating: 4 }, 100)]);
		expect((await trackingRow(db)).rating).toBe(4);
		await applyEvents(db, USER, APP_ORIGIN, [ev('tracking.rated', MID, { rating: null }, 200)]);
		expect((await trackingRow(db)).rating).toBeNull();
		expect((await trackingRow(db)).status).toBe('watching');
	});

	it('episode watched/unwatched follows LWW', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('episode.watched', MID, { season: 1, episode: 1 }, 200)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('episode.unwatched', MID, { season: 1, episode: 1 }, 100)
		]);
		const [older] = await db.select().from(episodeWatches);
		expect(older.watched).toBe(true);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('episode.unwatched', MID, { season: 1, episode: 1 }, 300)
		]);
		const [newer] = await db.select().from(episodeWatches);
		expect(newer.watched).toBe(false);
	});

	it('removed tombstone loses to a later re-add', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [ev('tracking.removed', MID, {}, 100)]);
		expect((await trackingRow(db)).removed).toBe(true);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'watching' }, 200)
		]);
		expect((await trackingRow(db)).removed).toBe(false);
	});

	it('a newer removal is not undone by an older re-add arriving afterward', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'watching' }, 100)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [ev('tracking.removed', MID, {}, 300)]);
		// A stale re-add (clock 200 < removal 300) arrives later — e.g. a delayed event from another device.
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'watching' }, 200)
		]);
		expect((await trackingRow(db)).removed).toBe(true);
	});

	it('persists media.* events without materializing anything from them', async () => {
		// Must reach the log to carry links to other devices, but must not touch a materialized table.
		const custom = '22222222-2222-4222-8222-222222222222';
		const applied = await applyEvents(db, USER, APP_ORIGIN, [
			ev('media.linked', custom, { targetId: MID, provider: 'tmdb', externalId: 'movie/603' }, 100),
			ev('media.match_declined', custom, {}, 200)
		]);
		expect(applied).toHaveLength(2);
		expect(await db.select().from(eventsTable)).toHaveLength(2);
		expect(await db.select().from(tracking)).toHaveLength(0);
		expect(await db.select().from(episodeWatches)).toHaveLength(0);
	});

	it('materializes nothing for an unlink either, so a rebuild stays exact', async () => {
		const custom = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
		const events = [
			ev('media.linked', custom, { targetId: MID, provider: 'tmdb', externalId: 'movie/603' }, 100),
			ev('media.unlinked', custom, {}, 200)
		];
		await applyEvents(db, USER, APP_ORIGIN, events);
		expect(await db.select().from(tracking).where(eq(tracking.userId, USER))).toEqual([]);
	});

	it('a media.linked event does not disturb the addedAt floor of a tracked title', async () => {
		// `addedAt` is defined over `tracking.*` only — here an *older* link would otherwise pull the floor down.
		const added = Date.UTC(2026, 1, 5);
		const older = Date.UTC(2025, 0, 1);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'watching' }, added)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('media.linked', MID, { targetId: MID, provider: 'tmdb', externalId: 'movie/603' }, older)
		]);
		expect((await trackingRow(db)).addedAt.getTime()).toBe(added);
	});

	it('media.deleted removes the row the user authored', async () => {
		const custom = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
		await db.insert(media).values({
			id: custom,
			provider: 'local',
			source: 'custom',
			ownerUserId: USER,
			type: 'movie',
			title: 'Mine'
		});

		await applyEvents(db, USER, APP_ORIGIN, [ev('media.deleted', custom, {}, 100)]);

		expect(await db.select().from(media)).toEqual([]);
	});

	it('media.deleted cannot reach the shared catalog or another account’s entry', async () => {
		// `entityId` is client-minted, so the ownership predicates are the gate, not a convenience.
		const USER2 = 'user-2';
		const theirs = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
		await db.insert(users).values({ id: USER2, email: 'u2@x.com', status: 'enabled' });
		await db.insert(media).values([
			{
				id: MID,
				provider: 'tmdb',
				externalId: 'movie/603',
				source: 'linked',
				type: 'movie',
				title: 'Shared'
			},
			{
				id: theirs,
				provider: 'local',
				source: 'custom',
				ownerUserId: USER2,
				type: 'movie',
				title: 'Theirs'
			}
		]);

		await applyEvents(db, USER, APP_ORIGIN, [
			ev('media.deleted', MID, {}, 100),
			ev('media.deleted', theirs, {}, 200)
		]);

		expect((await db.select().from(media)).map((m) => m.id).sort()).toEqual([MID, theirs].sort());
	});

	it('rebuildProjection re-applies a deletion rather than resurrecting the entry', async () => {
		// The one event that touches media. Replaying it is idempotent and correct — the entry really was deleted.
		const custom = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
		await db.insert(media).values({
			id: custom,
			provider: 'local',
			source: 'custom',
			ownerUserId: USER,
			type: 'movie',
			title: 'Mine'
		});
		await applyEvents(db, USER, APP_ORIGIN, [ev('media.deleted', custom, {}, 100)]);

		await rebuildProjection(db, USER);

		expect(await db.select().from(media)).toEqual([]);
	});

	it('rebuildProjection replays the log to the same materialized state', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'want_to_watch' }, 100)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.status_changed', MID, { status: 'watching' }, 200)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('episode.watched', MID, { season: 1, episode: 1 }, 300)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.favorite_toggled', MID, { favorite: true }, 400)
		]);

		const before = await trackingRow(db);
		const epsBefore = await db.select().from(episodeWatches);

		await rebuildProjection(db, USER);

		const after = await trackingRow(db);
		const epsAfter = await db.select().from(episodeWatches);
		expect(after).toEqual(before);
		expect(epsAfter).toEqual(epsBefore);
	});
});

describe('addedAt parity with the client projection', () => {
	// Two devices add the same title offline; only the arrival order differs.
	const JAN = Date.UTC(2026, 0, 10);
	const FEB = Date.UTC(2026, 1, 5);
	const MAR = Date.UTC(2026, 2, 20);

	it('is the earliest event clock even when the newer event arrives first', async () => {
		// Separate pushes: a single push is clock-sorted before it is applied, so only a round trip delivers newer first.
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'watching' }, MAR)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'want_to_watch' }, JAN)
		]);
		expect((await trackingRow(db)).addedAt.getTime()).toBe(JAN);
	});

	it('is unchanged when events arrive oldest-first', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'want_to_watch' }, JAN)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'watching' }, MAR)
		]);
		expect((await trackingRow(db)).addedAt.getTime()).toBe(JAN);
	});

	it('takes the minimum across a mixed push, matching the client projection', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'want_to_watch' }, MAR),
			ev('tracking.rated', MID, { rating: 4 }, JAN),
			ev('tracking.favorite_toggled', MID, { favorite: true }, FEB)
		]);
		expect((await trackingRow(db)).addedAt.getTime()).toBe(JAN);
	});

	it('ignores episode events, which never touch a tracking row', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'watching' }, FEB)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('episode.watched', MID, { season: 1, episode: 1 }, JAN)
		]);
		// The client's addedAt is a min over tracking.* events only — an earlier episode watch must not pull it back.
		expect((await trackingRow(db)).addedAt.getTime()).toBe(FEB);
	});

	it('is reproduced exactly by a rebuild from the log', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'watching' }, MAR)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.added', MID, { status: 'want_to_watch' }, JAN)
		]);
		const live = (await trackingRow(db)).addedAt.getTime();
		await rebuildProjection(db, USER);
		expect((await trackingRow(db)).addedAt.getTime()).toBe(live);
		expect((await trackingRow(db)).addedAt.getTime()).toBe(JAN);
	});

	it('keeps tracking.updatedAt monotonic when an older field write wins its own clock column', async () => {
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.status_changed', MID, { status: 'watching' }, 5_000)
		]);
		await applyEvents(db, USER, APP_ORIGIN, [
			ev('tracking.favorite_toggled', MID, { favorite: true }, 1_000)
		]);
		const live = await trackingRow(db);
		expect(live.favorite).toBe(true);
		expect(live.updatedAt.getTime()).toBe(5_000);

		await rebuildProjection(db, USER);
		expect((await trackingRow(db)).updatedAt.getTime()).toBe(5_000);
	});
});

describe('atomic sequence allocation and chunking', () => {
	it('assigns contiguous sequences across multi-batch pushes and leaves no gap on batch rollback', async () => {
		const batch = Array.from({ length: 65 }, (_, i) =>
			ev('episode.watched', MID, { season: 1, episode: i + 1 }, 1_000 + i)
		);
		const applied = await applyEvents(db, USER, APP_ORIGIN, batch);
		expect(applied).toHaveLength(65);
		expect(applied.map((e) => e.sequence)).toEqual(Array.from({ length: 65 }, (_, i) => i + 1));

		const originalBatch = db.batch.bind(db);
		db.batch = (async () => {
			throw new Error('simulated batch failure');
		}) as typeof db.batch;
		await expect(
			applyEvents(db, USER, APP_ORIGIN, [
				ev('episode.watched', MID, { season: 2, episode: 1 }, 2_000)
			])
		).rejects.toThrow('simulated batch failure');
		db.batch = originalBatch;

		// Next push continues cleanly at 66 with no sequence hole from the failed batch.
		const next = await applyEvents(db, USER, APP_ORIGIN, [
			ev('episode.watched', MID, { season: 2, episode: 1 }, 2_001)
		]);
		expect(next.map((e) => e.sequence)).toEqual([66]);
	});
});
