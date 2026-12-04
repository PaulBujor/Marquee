import { describe, expect, it } from 'vitest';
import { createTestDb } from '#lib/server/db/test-db.js';
import { media, tracking, users } from '#lib/server/db/schema.js';
import { writeExternalId } from './external-ids';
import { seedMediaId, personExternalId, personId } from '#lib/sync/events.js';
import type { MediaDetail, SeasonDetail } from '#lib/server/tmdb/index.js';
import { MEDIA_SYNC_REFRESH_MAX, resolveMediaSync } from './sync';

type Db = ReturnType<typeof createTestDb>;

const USER = 'u1';
const REFERENCED = 'movie/603';
const UNREFERENCED = 'movie/999';
const REF_ID = seedMediaId('tmdb', REFERENCED);
const T0 = 1_000_000_000_000;
/** A client-minted custom media id (random in production; fixed here for assertions). */
const CUSTOM_ID = '33333333-3333-4333-8333-333333333333';

function stub() {
	let calls = 0;
	return {
		calls: () => calls,
		client: {
			async getDetails(type: 'movie' | 'show', id: number): Promise<MediaDetail> {
				calls++;
				return {
					tmdbId: id,
					imdbId: null,
					type,
					title: `title-${id}`,
					year: 1999,
					overview: '',
					posterPath: '/p.jpg',
					backdropPath: '/b.jpg',
					rating: null,
					voteCount: 0,
					runtime: null,
					genres: [],
					cast: [
						{ id: 6193, name: 'Leonardo DiCaprio', character: 'Cobb', profilePath: '/leo.jpg' }
					],
					director: { id: 525, name: 'Christopher Nolan' },
					writers: [],
					producers: [],
					creators: [],
					trailer: null,
					releaseDate: '1999-03-31',
					status: null,
					inProduction: null,
					firstAirDate: null,
					lastAirDate: null,
					seasons: [],
					similar: []
				};
			},
			async getSeason(): Promise<SeasonDetail> {
				return { seasonNumber: 0, name: '', overview: '', episodes: [] };
			}
		}
	};
}

/** Seeds the `tracking` projection row the anti-abuse gate validates requests against. */
async function addTracking(db: Db, i: number, mediaId: string): Promise<void> {
	await db.insert(tracking).values({
		id: `${USER}::${mediaId}`,
		userId: USER,
		mediaId,
		addedAt: new Date(1000 + i),
		updatedAt: new Date(1000 + i)
	});
}

async function storeFreshMovie(db: Db, externalId: string, over: Record<string, unknown> = {}) {
	await db.insert(media).values({
		id: seedMediaId('tmdb', externalId),
		provider: 'tmdb',
		externalId,
		type: 'movie',
		title: `cached-${externalId}`,
		releaseDate: '1999-03-31',
		version: 1,
		refreshedAt: T0,
		...over
	});
}

async function seed() {
	const db = createTestDb();
	await db.insert(users).values({ id: USER, email: 'u1@test.dev', status: 'enabled' });
	await addTracking(db, 1, REF_ID);
	return db;
}

describe('resolveMediaSync', () => {
	it('hydrates + returns media the user references, ignoring unreferenced refs', async () => {
		const db = await seed();
		const { client, calls } = stub();
		const res = await resolveMediaSync(db, client, USER, {
			refs: [
				{ provider: 'tmdb', externalId: REFERENCED },
				{ provider: 'tmdb', externalId: UNREFERENCED } // not in the user's tracking
			],
			have: []
		});
		expect(res.media).toHaveLength(1);
		expect(res.media[0]).toMatchObject({ id: REF_ID, title: 'title-603', version: 1 });
		expect(calls()).toBe(1);
	});

	it('carries the hydrated cast and crew back on the returned record', async () => {
		const db = await seed();
		const { client } = stub();
		const res = await resolveMediaSync(db, client, USER, {
			refs: [{ provider: 'tmdb', externalId: REFERENCED }],
			have: []
		});
		expect(res.media[0].credits).toEqual([
			{
				personId: personId('tmdb', 6193),
				externalId: personExternalId(6193),
				name: 'Leonardo DiCaprio',
				profilePath: '/leo.jpg',
				role: 'cast',
				character: 'Cobb',
				sortOrder: 0
			},
			{
				personId: personId('tmdb', 525),
				externalId: personExternalId(525),
				name: 'Christopher Nolan',
				profilePath: null,
				role: 'director',
				character: null,
				sortOrder: 0
			}
		]);
	});

	it('reports a title with no credits as an empty list, never as unknown', async () => {
		const db = await seed();
		// No credits ever stored — `null` would tell the client "keep what you have", which is wrong for a list the server is authoritative about.
		await storeFreshMovie(db, REFERENCED);
		const { client } = stub();
		const res = await resolveMediaSync(db, client, USER, {
			refs: [],
			have: [{ id: REF_ID, version: 0 }]
		});
		expect(res.media[0].credits).toEqual([]);
	});

	it('carries unavailableAt (epoch ms) once the version moved, so the client learns the state', async () => {
		const db = await seed();
		// Version 2 is what a 404 write produces: the field changed, so the version-diff can see it.
		await storeFreshMovie(db, REFERENCED, { unavailableAt: new Date(T0), version: 2 });
		const { client } = stub();

		const res = await resolveMediaSync(db, client, USER, {
			refs: [],
			have: [{ id: REF_ID, version: 1 }]
		});

		expect(res.media[0].unavailableAt).toBe(T0);
	});

	it('returns a stored row the client reports version 0 for (cross-device catch-up)', async () => {
		const db = await seed();
		const { client } = stub();
		// Device A stores it via a ref.
		await resolveMediaSync(db, client, USER, {
			refs: [{ provider: 'tmdb', externalId: REFERENCED }],
			have: []
		});
		// Device B has the tracking row but no local copy — it asks by reporting version 0.
		const res = await resolveMediaSync(db, client, USER, {
			refs: [],
			have: [{ id: REF_ID, version: 0 }]
		});
		expect(res.media.map((m) => m.id)).toContain(REF_ID);
	});

	it('ignores an id the request never asked about, even if referenced', async () => {
		const db = await seed();
		const { client } = stub();
		await resolveMediaSync(db, client, USER, {
			refs: [{ provider: 'tmdb', externalId: REFERENCED }],
			have: []
		});
		// Empty request → nothing returned; the client must ask via `have` for a version-diff.
		const res = await resolveMediaSync(db, client, USER, { refs: [], have: [] });
		expect(res.media).toEqual([]);
	});

	it('omits a row the client already has at the current version (version-diff)', async () => {
		const db = await seed();
		const { client } = stub();
		await resolveMediaSync(db, client, USER, {
			refs: [{ provider: 'tmdb', externalId: REFERENCED }],
			have: []
		});
		// Client reports version 1 → nothing to send back.
		const upToDate = await resolveMediaSync(db, client, USER, {
			refs: [],
			have: [{ id: REF_ID, version: 1 }]
		});
		expect(upToDate.media).toEqual([]);
		const behind = await resolveMediaSync(db, client, USER, {
			refs: [],
			have: [{ id: REF_ID, version: 0 }]
		});
		expect(behind.media.map((m) => m.id)).toEqual([REF_ID]);
	});

	it('resolves a ref through a stored alias instead of deriving a second id', async () => {
		const db = await seed();
		// A row stored under an id the derivation does not reach (a linked title). The alias is the only
		// thing that connects the ref to it, so deriving instead would hydrate + store a duplicate.
		const linkedId = '44444444-4444-4444-8444-444444444444';
		await db.insert(media).values({
			id: linkedId,
			provider: 'tmdb',
			externalId: REFERENCED,
			type: 'movie',
			title: 'linked',
			version: 3,
			refreshedAt: T0
		});
		await writeExternalId(db, linkedId, 'tmdb', REFERENCED);
		await addTracking(db, 2, linkedId);

		const { client, calls } = stub();
		const res = await resolveMediaSync(
			db,
			client,
			USER,
			{ refs: [{ provider: 'tmdb', externalId: REFERENCED }], have: [] },
			T0
		);
		expect(calls()).toBe(0);
		expect(res.media.map((m) => m.id)).toEqual([linkedId]);
		expect(await db.select().from(media)).toHaveLength(1); // no second row under the derived id
	});

	it('derives the id for a ref no alias names (a title nobody has stored)', async () => {
		const db = await seed();
		const { client, calls } = stub();
		const res = await resolveMediaSync(
			db,
			client,
			USER,
			{ refs: [{ provider: 'tmdb', externalId: REFERENCED }], have: [] },
			T0
		);
		expect(calls()).toBe(1);
		expect(res.media.map((m) => m.id)).toEqual([REF_ID]);
	});

	it('does not let an alias through for an id the user does not track', async () => {
		const db = await seed();
		const storedId = '55555555-5555-4555-8555-555555555555';
		await db.insert(media).values({
			id: storedId,
			provider: 'tmdb',
			externalId: REFERENCED,
			type: 'movie',
			title: 'not mine to ask about',
			version: 1,
			refreshedAt: T0
		});
		await writeExternalId(db, storedId, 'tmdb', REFERENCED);

		const { client, calls } = stub();
		const res = await resolveMediaSync(
			db,
			client,
			USER,
			{ refs: [{ provider: 'tmdb', externalId: REFERENCED }], have: [] },
			T0
		);
		// The gate runs on the resolved id, so an alias pointing anywhere else widens nothing.
		expect(res.media).toEqual([]);
		expect(calls()).toBe(0);
	});

	it('still hydrates a ref the alias table does not name', async () => {
		const db = await seed();
		// Aliases exist for other titles; a ref they do not name must hydrate exactly as before.
		// An alias can only name a stored row (the FK to `media` forbids anything else), so "resolved but
		// not stored" is not a state that exists — the missing-row path is always the derived one.
		const otherId = seedMediaId('tmdb', UNREFERENCED);
		await db.insert(media).values({
			id: otherId,
			provider: 'tmdb',
			externalId: UNREFERENCED,
			type: 'movie',
			title: 'o'
		});
		await writeExternalId(db, otherId, 'tmdb', UNREFERENCED);
		await writeExternalId(db, otherId, 'imdb', 'tt0133093');

		const { client, calls } = stub();
		const res = await resolveMediaSync(
			db,
			client,
			USER,
			{ refs: [{ provider: 'tmdb', externalId: REFERENCED }], have: [] },
			T0
		);
		expect(calls()).toBe(1);
		expect(res.media.map((m) => m.id)).toEqual([REF_ID]);
	});

	it('returns nothing when the request is empty', async () => {
		const db = createTestDb();
		await db.insert(users).values({ id: USER, email: 'u1@test.dev', status: 'enabled' });
		const { client } = stub();
		const res = await resolveMediaSync(db, client, USER, { refs: [], have: [] });
		expect(res.media).toEqual([]);
	});

	it('skips a fresh stored row — no TMDB fetch', async () => {
		const db = await seed();
		await storeFreshMovie(db, REFERENCED);
		const { client, calls } = stub();
		const res = await resolveMediaSync(
			db,
			client,
			USER,
			{ refs: [{ provider: 'tmdb', externalId: REFERENCED }], have: [{ id: REF_ID, version: 0 }] },
			T0
		);
		expect(calls()).toBe(0);
		expect(res.media.map((m) => m.id)).toEqual([REF_ID]);
		expect(res.pending).toBe(false);
	});

	it("does not re-hydrate an existing row past its airing TTL — that is the cron's job now", async () => {
		const db = createTestDb();
		await db.insert(users).values({ id: USER, email: 'u1@test.dev', status: 'enabled' });
		const ext = 'show/1396';
		await addTracking(db, 1, seedMediaId('tmdb', ext));
		await db.insert(media).values({
			id: seedMediaId('tmdb', ext),
			provider: 'tmdb',
			externalId: ext,
			type: 'show',
			title: 'old',
			status: 'Returning Series',
			inProduction: true,
			version: 1,
			refreshedAt: T0 - 13 * 3600_000 // >12h ago → past the airing TTL, but already stored
		});
		const { client, calls } = stub();
		const res = await resolveMediaSync(
			db,
			client,
			USER,
			{
				refs: [{ provider: 'tmdb', externalId: ext }],
				have: [{ id: seedMediaId('tmdb', ext), version: 1 }]
			},
			T0
		);
		expect(calls()).toBe(0); // request-time sync never re-pulls an existing row, TTL or not
		expect(res.media).toEqual([]);
		expect(res.pending).toBe(false);
	});

	it('caps hydration per request and drains the rest via `pending`', async () => {
		const db = createTestDb();
		await db.insert(users).values({ id: USER, email: 'u1@test.dev', status: 'enabled' });
		const total = MEDIA_SYNC_REFRESH_MAX + 5;
		const refs: { provider: 'tmdb'; externalId: string }[] = [];
		for (let i = 0; i < total; i++) {
			const ext = `movie/${2000 + i}`;
			await addTracking(db, i, seedMediaId('tmdb', ext));
			refs.push({ provider: 'tmdb', externalId: ext });
		}
		const { client, calls } = stub();

		// First pass hydrates only up to the cap and flags there's more to do.
		const first = await resolveMediaSync(db, client, USER, { refs, have: [] }, T0);
		expect(calls()).toBe(MEDIA_SYNC_REFRESH_MAX);
		expect(first.pending).toBe(true);
		expect(first.media).toHaveLength(MEDIA_SYNC_REFRESH_MAX);

		const second = await resolveMediaSync(db, client, USER, { refs, have: [] }, T0);
		expect(calls()).toBe(total); // the remaining 5, no re-fetch of the first 25
		expect(second.pending).toBe(false);
		expect(new Set(second.media.map((m) => m.id)).size).toBe(total);
	});

	it('does not return a private row owned by somebody else, even when asked for by id', async () => {
		// Referencing an id proves only that the asker minted an event for it — anyone can do that
		// for any id. Ownership, not the tracking gate, is what keeps a private entry private.
		const db = await seed();
		await db.insert(users).values({ id: 'u2', email: 'u2@test.dev', status: 'enabled' });
		await db.insert(media).values({
			id: CUSTOM_ID,
			provider: 'local',
			externalId: null,
			source: 'custom',
			ownerUserId: 'u2',
			type: 'movie',
			title: "someone else's private entry",
			version: 1,
			refreshedAt: T0
		});
		// u1 claims to track it, which the gate accepts — the ownership filter is the real defence.
		await db.insert(tracking).values({
			id: `${USER}::${CUSTOM_ID}`,
			userId: USER,
			mediaId: CUSTOM_ID,
			addedAt: new Date(T0),
			updatedAt: new Date(T0)
		});

		const { client } = stub();
		const res = await resolveMediaSync(
			db,
			client,
			USER,
			{ refs: [], have: [{ id: CUSTOM_ID, version: 0 }] },
			T0
		);
		expect(res.media).toHaveLength(0);
	});

	it('returns a large stored library across chunked IN queries', async () => {
		// More titles than the chunk size and than D1's 100-param cap, so the `IN (...)` must be split.
		const db = createTestDb();
		await db.insert(users).values({ id: USER, email: 'u1@test.dev', status: 'enabled' });
		const N = 205;
		const have: { id: string; version: number }[] = [];
		for (let i = 0; i < N; i++) {
			const ext = `movie/${1000 + i}`;
			await addTracking(db, i, seedMediaId('tmdb', ext));
			await storeFreshMovie(db, ext, { title: `t-${i}` });
			have.push({ id: seedMediaId('tmdb', ext), version: 0 });
		}
		const { client, calls } = stub();
		const res = await resolveMediaSync(db, client, USER, { refs: [], have }, T0);
		expect(calls()).toBe(0);
		expect(res.media).toHaveLength(N);
		expect(new Set(res.media.map((m) => m.id)).size).toBe(N);
	});

	it('resolves multiple refs through stored aliases in batched lookup without calling TMDB', async () => {
		const db = createTestDb();
		await db.insert(users).values({ id: USER, email: 'u1@test.dev', status: 'enabled' });
		const idA = '55555555-5555-4555-8555-555555555555';
		const idB = '66666666-6666-4666-8666-666666666666';
		for (const [idx, [id, ext]] of [
			[idA, 'movie/701'],
			[idB, 'movie/702']
		].entries()) {
			await db.insert(media).values({
				id,
				provider: 'tmdb',
				externalId: ext,
				type: 'movie',
				title: `aliased-${idx}`,
				version: 1,
				refreshedAt: T0
			});
			await writeExternalId(db, id, 'tmdb', ext);
			await addTracking(db, idx + 1, id);
		}

		const { client, calls } = stub();
		const res = await resolveMediaSync(
			db,
			client,
			USER,
			{
				refs: [
					{ provider: 'tmdb', externalId: 'movie/701' },
					{ provider: 'tmdb', externalId: 'movie/702' }
				],
				have: []
			},
			T0
		);
		expect(calls()).toBe(0);
		expect(res.media.map((m) => m.id).sort()).toEqual([idA, idB]);
	});
});
