import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { chunkBySize } from '#lib/server/db/chunk.js';
import { createTestDb } from '#lib/server/db/test-db.js';
import {
	episodes,
	episodeWatches,
	events,
	media,
	notificationLog,
	pushSubscriptions,
	tracking,
	users
} from '#lib/server/db/schema.js';
import type { EventPayload, TrackingStatus } from '#lib/sync/events.js';
import type { PushPayload, PushResult, PushSender, PushTarget } from './index';
import {
	DIGEST_MAX_SENDS_PER_RUN,
	localDateHour,
	selectNotifiableEpisodes,
	sendNewReleaseDigest,
	summariseSyncedChanges,
	type SyncedTitleChange
} from './digest';

type Db = ReturnType<typeof createTestDb>;

// 07:00 UTC = 09:00 in Madrid (UTC+2 in July) — a user there is "due" this run.
const NOW = new Date('2026-07-27T07:00:00Z');
const MADRID = 'Europe/Madrid';
const USER = 'user-1';
const SHOW = 'media-show-1';

function fakeSender(gone = new Set<string>()): {
	sender: PushSender;
	calls: { endpoint: string; payload: PushPayload }[];
} {
	const calls: { endpoint: string; payload: PushPayload }[] = [];
	const sender: PushSender = {
		async send(target: PushTarget, payload: PushPayload): Promise<PushResult> {
			calls.push({ endpoint: target.endpoint, payload });
			return gone.has(target.endpoint)
				? { ok: false, status: 410, gone: true }
				: { ok: true, status: 201, gone: false };
		}
	};
	return { sender, calls };
}

async function seedSub(db: Db, endpoint: string, timezone: string | null): Promise<void> {
	await db.insert(pushSubscriptions).values({
		userId: USER,
		endpoint,
		p256dh: 'p256',
		auth: 'authsecret',
		deviceId: 'device-1',
		timezone,
		createdAt: NOW,
		lastUsedAt: NOW
	});
}

async function seedShowEpisode(db: Db, airDate: string, status: TrackingStatus): Promise<void> {
	await db
		.insert(media)
		.values({ id: SHOW, type: 'show', title: 'Breaking Bad', externalId: 'show/1396' });
	await db.insert(episodes).values({
		mediaId: SHOW,
		seasonNumber: 2,
		episodeNumber: 1,
		name: 'Seven Thirty-Seven',
		airDate
	});
	await db.insert(tracking).values({ id: `${USER}::${SHOW}`, userId: USER, mediaId: SHOW, status });
}

async function seedEpisode(
	db: Db,
	mediaId: string,
	season: number,
	episode: number,
	airDate: string
): Promise<void> {
	await db
		.insert(episodes)
		.values({ mediaId, seasonNumber: season, episodeNumber: episode, airDate });
}

async function seedShow(
	db: Db,
	mediaId: string,
	title: string,
	externalId: string,
	status: TrackingStatus
): Promise<void> {
	await db.insert(media).values({ id: mediaId, type: 'show', title, externalId });
	await db.insert(tracking).values({ id: `${USER}::${mediaId}`, userId: USER, mediaId, status });
}

async function seedWatch(db: Db, mediaId: string, season: number, episode: number): Promise<void> {
	await db.insert(episodeWatches).values({
		id: `${USER}::${mediaId}::s${season}e${episode}`,
		userId: USER,
		mediaId,
		season,
		episode,
		watched: true
	});
}

let db: Db;
let nextSequence = 1;
beforeEach(async () => {
	db = createTestDb();
	nextSequence = 1;
	await db.insert(users).values({ id: USER, email: 'u1@x.com', status: 'enabled' });
});

async function seedApiEvent(
	type: 'tracking.added' | 'tracking.status_changed' | 'episode.watched' | 'episode.unwatched',
	entityId: string,
	payload: EventPayload = { status: 'watching' }
): Promise<void> {
	await db.insert(events).values({
		id: `evt-${nextSequence}`,
		userId: USER,
		sequence: nextSequence++,
		type,
		entityId,
		payload,
		deviceId: 'bridge',
		origin: 'api',
		clientCreatedAt: NOW.getTime(),
		serverReceivedAt: NOW
	});
}

describe('localDateHour', () => {
	it('resolves the local hour + date for a timezone', () => {
		expect(localDateHour(NOW, MADRID)).toEqual({ date: '2026-07-27', hour: 9 });
		expect(localDateHour(NOW, 'America/New_York')).toEqual({ date: '2026-07-27', hour: 3 });
	});

	it('falls back to UTC on a bad timezone', () => {
		expect(localDateHour(NOW, 'Not/AZone')).toEqual({ date: '2026-07-27', hour: 7 });
		expect(localDateHour(NOW, null)).toEqual({ date: '2026-07-27', hour: 7 });
	});
});

describe('selectNotifiableEpisodes', () => {
	const wanted = (airDate: string | null) => ({ mediaId: 'm1', airDate, status: 'want_to_watch' });
	const LONG_RUNNING = new Map([['m1', '2020-01-01']]);

	it('passes a show being watched straight through', () => {
		const row = { mediaId: 'm1', airDate: '2026-07-27', status: 'watching' };
		expect(selectNotifiableEpisodes([row], new Set(), LONG_RUNNING)).toEqual([row]);
	});

	it('passes a completed show through, so a returning season still notifies', () => {
		const row = { mediaId: 'm1', airDate: '2026-07-27', status: 'completed' };
		expect(selectNotifiableEpisodes([row], new Set(), LONG_RUNNING)).toEqual([row]);
	});

	it('never notifies an abandoned show, even one watched and still running', () => {
		// Watch records would otherwise wave this through; pinned here, not left to the caller's filter.
		const row = { mediaId: 'm1', airDate: '2026-07-27', status: 'did_not_finish' };
		expect(selectNotifiableEpisodes([row], new Set(['m1']), LONG_RUNNING)).toEqual([]);
		expect(
			selectNotifiableEpisodes([row], new Set(['m1']), new Map([['m1', '2026-07-27']]))
		).toEqual([]);
	});

	it('drops a mid-run episode of a want-to-watch show nothing has been watched of', () => {
		expect(selectNotifiableEpisodes([wanted('2026-07-27')], new Set(), LONG_RUNNING)).toEqual([]);
	});

	it('keeps a want-to-watch show once an episode has been watched, despite the stale status', () => {
		const row = wanted('2026-07-27');
		expect(selectNotifiableEpisodes([row], new Set(['m1']), LONG_RUNNING)).toEqual([row]);
	});

	it('keeps the premiere of a want-to-watch show added before it aired', () => {
		const row = wanted('2026-07-27');
		expect(selectNotifiableEpisodes([row], new Set(), new Map([['m1', '2026-07-27']]))).toEqual([
			row
		]);
	});

	it("drops a want-to-watch episode whose premiere can't be resolved", () => {
		expect(selectNotifiableEpisodes([wanted('2026-07-27')], new Set(), new Map())).toEqual([]);
	});

	it('drops an undated want-to-watch episode unless something has been watched', () => {
		expect(
			selectNotifiableEpisodes([wanted(null)], new Set(), new Map([['m1', '2026-07-27']]))
		).toEqual([]);
		expect(selectNotifiableEpisodes([wanted(null)], new Set(['m1']), new Map())).toHaveLength(1);
	});
});

describe('summariseSyncedChanges', () => {
	function change(title: string | null, changes: number, watchedEpisodes = 0): SyncedTitleChange {
		return { entityId: title ?? 'gone', title, externalId: 'show/1396', changes, watchedEpisodes };
	}

	it('says nothing when nothing changed', () => {
		expect(summariseSyncedChanges([])).toBeNull();
	});

	it('describes a single change', () => {
		expect(summariseSyncedChanges([change('Breaking Bad', 1)])).toMatchObject({
			title: 'Library updated',
			body: '1 change synced from a connected app — Breaking Bad — 1 change',
			url: '/title/show/1396'
		});
	});

	it('names watched episodes by their own wording', () => {
		expect(summariseSyncedChanges([change('Breaking Bad', 3, 3)])?.body).toBe(
			'3 changes synced from a connected app — Breaking Bad — 3 episodes watched'
		);
	});

	it('collapses several titles into one line, naming two of them', () => {
		const payload = summariseSyncedChanges([
			change('Breaking Bad', 3, 3),
			change('Dune', 1),
			change('Andor', 1)
		]);
		expect(payload?.body).toBe(
			'5 changes synced from a connected app — Breaking Bad — 3 episodes watched; Dune — 1 change'
		);
		expect(payload?.url).toBe('/');
	});

	it('falls back to the count alone past the title cap', () => {
		const many = Array.from({ length: 26 }, (_, i) => change(`Title ${i}`, 1));
		expect(summariseSyncedChanges(many)?.body).toBe('25+ titles updated from a connected app');
	});

	it('never names a title it has no name for', () => {
		expect(summariseSyncedChanges([change(null, 2)])?.body).toBe(
			'2 changes synced from a connected app'
		);
	});
});

describe('sendNewReleaseDigest', () => {
	it('pushes a newly-aired episode to a due user once, and logs it', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShowEpisode(db, '2026-07-27', 'watching');
		const { sender, calls } = fakeSender();

		const first = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(first).toEqual({ dueUsers: 1, sent: 1, pruned: 0 });
		expect(calls[0].payload.url).toBe('/title/show/1396');
		expect(await db.select().from(notificationLog)).toHaveLength(1);

		// Ledger dedupe: a second run at the same hour sends nothing more.
		const second = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(second).toEqual({ dueUsers: 1, sent: 0, pruned: 0 });
		expect(calls).toHaveLength(1);
	});

	it('never announces a title the user wrote themselves', async () => {
		// A custom entry's clamped air dates land in this window and pass the premiere test, so only the `source` filter stops it.
		const CUSTOM = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
		await seedSub(db, 'https://push.example/custom', MADRID);
		await db.insert(media).values({
			id: CUSTOM,
			provider: 'local',
			source: 'custom',
			ownerUserId: USER,
			type: 'show',
			title: 'Midnight Cassette Club',
			externalId: null
		});
		await db
			.insert(tracking)
			.values({ id: `${USER}::${CUSTOM}`, userId: USER, mediaId: CUSTOM, status: 'want_to_watch' });
		await seedEpisode(db, CUSTOM, 1, 1, '2026-07-27');
		await seedEpisode(db, CUSTOM, 1, 2, '2026-07-27');
		const { sender, calls } = fakeSender();

		expect(await sendNewReleaseDigest(db, {} as Env, NOW, sender)).toEqual({
			dueUsers: 1,
			sent: 0,
			pruned: 0
		});
		expect(calls).toHaveLength(0);
	});

	it('stays silent for a new episode of a long-running show nothing has been watched of', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'want_to_watch');
		await seedEpisode(db, SHOW, 1, 1, '2020-01-20'); // the premiere, long past
		await seedEpisode(db, SHOW, 5, 11, '2026-07-27'); // airing now
		const { sender, calls } = fakeSender();

		expect(await sendNewReleaseDigest(db, {} as Env, NOW, sender)).toEqual({
			dueUsers: 1,
			sent: 0,
			pruned: 0
		});
		expect(calls).toHaveLength(0);
	});

	it('pushes the premiere of a show added before it existed', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'want_to_watch');
		await seedEpisode(db, SHOW, 1, 1, '2026-07-27');
		const { sender, calls } = fakeSender();

		expect(await sendNewReleaseDigest(db, {} as Env, NOW, sender)).toMatchObject({ sent: 1 });
		expect(calls).toHaveLength(1);
	});

	it('pushes a mid-run episode once an episode has actually been watched', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'want_to_watch');
		await seedEpisode(db, SHOW, 1, 1, '2020-01-20');
		await seedEpisode(db, SHOW, 5, 11, '2026-07-27');
		await seedWatch(db, SHOW, 1, 1);
		const { sender, calls } = fakeSender();

		// Status is still `want_to_watch` — the watch record is what qualifies it.
		expect(await sendNewReleaseDigest(db, {} as Env, NOW, sender)).toMatchObject({ sent: 1 });
		expect(calls).toHaveLength(1);
	});

	it('pushes a new season of a show marked completed', async () => {
		// `completed` is stale by design once a show returns; no watch rows needed.
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'completed');
		await seedEpisode(db, SHOW, 1, 1, '2020-01-20');
		await seedEpisode(db, SHOW, 6, 1, '2026-07-27');
		const { sender, calls } = fakeSender();

		expect(await sendNewReleaseDigest(db, {} as Env, NOW, sender)).toMatchObject({ sent: 1 });
		expect(calls).toHaveLength(1);
	});

	it('pushes a mid-run episode of a show marked watching without ticking episodes', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'watching');
		await seedEpisode(db, SHOW, 1, 1, '2020-01-20');
		await seedEpisode(db, SHOW, 5, 11, '2026-07-27');
		const { sender, calls } = fakeSender();

		expect(await sendNewReleaseDigest(db, {} as Env, NOW, sender)).toMatchObject({ sent: 1 });
		expect(calls).toHaveLength(1);
	});

	it('skips a user for whom it is not 9AM local', async () => {
		await seedSub(db, 'https://push.example/ep-1', 'America/New_York'); // 03:00 local
		await seedShowEpisode(db, '2026-07-27', 'watching');
		const { sender, calls } = fakeSender();
		expect(await sendNewReleaseDigest(db, {} as Env, NOW, sender)).toEqual({
			dueUsers: 0,
			sent: 0,
			pruned: 0
		});
		expect(calls).toHaveLength(0);
	});

	it('scopes the candidate read to due timezones, without dropping a due user in a different one', async () => {
		const USER_2 = 'user-2';
		await db.insert(users).values({ id: USER_2, email: 'u2@x.com', status: 'enabled' });

		// Due: Madrid, 9AM local at 07:00 UTC.
		await seedSub(db, 'https://push.example/madrid', MADRID);
		await seedShowEpisode(db, '2026-07-27', 'watching');

		// Not due: New York, 3AM local at 07:00 UTC — must not shadow the Madrid user above.
		await db.insert(pushSubscriptions).values({
			userId: USER_2,
			endpoint: 'https://push.example/ny',
			p256dh: 'p256',
			auth: 'authsecret',
			deviceId: 'device-2',
			timezone: 'America/New_York',
			createdAt: NOW,
			lastUsedAt: NOW
		});
		await db.insert(media).values({
			id: 'media-show-2',
			type: 'show',
			title: 'Better Call Saul',
			externalId: 'show/60059'
		});
		await db.insert(episodes).values({
			mediaId: 'media-show-2',
			seasonNumber: 1,
			episodeNumber: 1,
			airDate: '2026-07-27'
		});
		await db.insert(tracking).values({
			id: `${USER_2}::media-show-2`,
			userId: USER_2,
			mediaId: 'media-show-2',
			status: 'watching'
		});

		const { sender, calls } = fakeSender();
		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(result).toEqual({ dueUsers: 1, sent: 1, pruned: 0 });
		expect(calls).toHaveLength(1);
		expect(calls[0].payload.url).toBe('/title/show/1396');
	});

	it('treats a null timezone as UTC when determining due-ness', async () => {
		const utcNow = new Date('2026-07-27T09:00:00Z');
		await seedSub(db, 'https://push.example/ep-1', null);
		await seedShowEpisode(db, '2026-07-27', 'watching');
		const { sender, calls } = fakeSender();

		const result = await sendNewReleaseDigest(db, {} as Env, utcNow, sender);
		expect(result).toEqual({ dueUsers: 1, sent: 1, pruned: 0 });
		expect(calls).toHaveLength(1);
	});

	it('notifies due users across a mix of a named due timezone and null (UTC) in the same run', async () => {
		// 09:00 UTC in January — London has no DST offset then, so it's 9AM local, as is a null-timezone subscription.
		const winterNow = new Date('2026-01-27T09:00:00Z');
		const USER_2 = 'user-2';
		await db.insert(users).values({ id: USER_2, email: 'u2@x.com', status: 'enabled' });

		await seedSub(db, 'https://push.example/london', 'Europe/London');
		await seedShowEpisode(db, '2026-01-27', 'watching');

		await db.insert(pushSubscriptions).values({
			userId: USER_2,
			endpoint: 'https://push.example/utc',
			p256dh: 'p256',
			auth: 'authsecret',
			deviceId: 'device-2',
			timezone: null,
			createdAt: winterNow,
			lastUsedAt: winterNow
		});
		await db.insert(media).values({
			id: 'media-show-2',
			type: 'show',
			title: 'Better Call Saul',
			externalId: 'show/60059'
		});
		await db.insert(episodes).values({
			mediaId: 'media-show-2',
			seasonNumber: 1,
			episodeNumber: 1,
			airDate: '2026-01-27'
		});
		await db.insert(tracking).values({
			id: `${USER_2}::media-show-2`,
			userId: USER_2,
			mediaId: 'media-show-2',
			status: 'watching'
		});

		const { sender, calls } = fakeSender();
		const result = await sendNewReleaseDigest(db, {} as Env, winterNow, sender);
		expect(result).toEqual({ dueUsers: 2, sent: 2, pruned: 0 });
		expect(calls.map((c) => c.payload.url).sort()).toEqual([
			'/title/show/1396',
			'/title/show/60059'
		]);
	});

	it('ignores releases outside the grace window', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShowEpisode(db, '2026-07-24', 'watching'); // 3 days ago, GRACE_DAYS=2
		expect((await sendNewReleaseDigest(db, {} as Env, NOW, fakeSender().sender)).sent).toBe(0);
	});

	it('ignores a did_not_finish show even with a release in the window — a deliberate opt-out, not staleness', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShowEpisode(db, '2026-07-27', 'did_not_finish');
		expect((await sendNewReleaseDigest(db, {} as Env, NOW, fakeSender().sender)).sent).toBe(0);
	});

	it('notifies a completed show given a new release — tracking.status is never corrected server-side, so this query has to tolerate it being stale', async () => {
		// Nothing writes `tracking.status` back server-side (see `deriveStatus`); the query includes `completed` itself.
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShowEpisode(db, '2026-07-27', 'completed');
		const { sender, calls } = fakeSender();
		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(result.sent).toBe(1);
		expect(calls[0].payload.url).toBe('/title/show/1396');
	});

	it('prunes a subscription the push service reports gone', async () => {
		await seedSub(db, 'https://push.example/dead', MADRID);
		await seedShowEpisode(db, '2026-07-27', 'watching');
		const { sender } = fakeSender(new Set(['https://push.example/dead']));

		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(result).toMatchObject({ dueUsers: 1, sent: 0, pruned: 1 });
		expect(await db.select().from(pushSubscriptions)).toHaveLength(0);
		// Not delivered, so not logged — a live device next time still gets it.
		expect(await db.select().from(notificationLog)).toHaveLength(0);
	});

	it('notifies a movie released within the window', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await db.insert(media).values({
			id: 'media-movie-1',
			type: 'movie',
			title: 'Dune',
			externalId: 'movie/438631',
			releaseDate: '2026-07-26'
		});
		await db.insert(tracking).values({
			id: `${USER}::media-movie-1`,
			userId: USER,
			mediaId: 'media-movie-1',
			status: 'want_to_watch'
		});
		const { sender, calls } = fakeSender();

		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(result.sent).toBe(1);
		expect(calls[0].payload).toMatchObject({
			title: 'Dune',
			body: 'Out now',
			url: '/title/movie/438631'
		});
		const logged = await db.select().from(notificationLog).where(eq(notificationLog.userId, USER));
		expect(logged[0].id).toBe(`${USER}::media-movie-1::release`);
	});

	it('does not notify a completed movie — unlike shows, a movie release date never moves', async () => {
		// Deliberately asymmetric: a movie's release date never drifts, so `completed` staying excluded is never wrong.
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await db.insert(media).values({
			id: 'media-movie-1',
			type: 'movie',
			title: 'Dune',
			externalId: 'movie/438631',
			releaseDate: '2026-07-26'
		});
		await db.insert(tracking).values({
			id: `${USER}::media-movie-1`,
			userId: USER,
			mediaId: 'media-movie-1',
			status: 'completed'
		});
		expect((await sendNewReleaseDigest(db, {} as Env, NOW, fakeSender().sender)).sent).toBe(0);
	});

	it('groups multiple new episodes of one show into a single push', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'watching');
		await seedEpisode(db, SHOW, 2, 1, '2026-07-26');
		await seedEpisode(db, SHOW, 2, 2, '2026-07-27');
		await seedEpisode(db, SHOW, 2, 3, '2026-07-27');
		const { sender, calls } = fakeSender();

		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(result).toEqual({ dueUsers: 1, sent: 1, pruned: 0 });
		expect(calls).toHaveLength(1);
		expect(calls[0].payload).toMatchObject({
			title: 'Breaking Bad',
			body: '3 new episodes',
			url: '/title/show/1396'
		});
		// Every underlying episode is logged individually, so a later run's dedupe is per-episode.
		const logged = await db.select().from(notificationLog).where(eq(notificationLog.userId, USER));
		expect(logged).toHaveLength(3);

		const second = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(second).toEqual({ dueUsers: 1, sent: 0, pruned: 0 });
		expect(calls).toHaveLength(1);
	});

	it('collapses releases across multiple shows into one summary push', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'watching');
		await seedEpisode(db, SHOW, 2, 1, '2026-07-27');
		await seedShow(db, 'media-show-2', 'Better Call Saul', 'show/60059', 'want_to_watch');
		await seedEpisode(db, 'media-show-2', 1, 1, '2026-07-27');
		const { sender, calls } = fakeSender();

		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(result).toEqual({ dueUsers: 1, sent: 1, pruned: 0 });
		expect(calls).toHaveLength(1);
		expect(calls[0].payload).toMatchObject({
			title: 'New releases',
			body: '2 new releases across 2 titles',
			url: '/'
		});
		const logged = await db.select().from(notificationLog).where(eq(notificationLog.userId, USER));
		expect(logged).toHaveLength(2);
	});

	it('falls back to the rich single-episode form once a group shrinks to one fresh item', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'watching');
		await seedEpisode(db, SHOW, 2, 1, '2026-07-26');
		await seedEpisode(db, SHOW, 2, 2, '2026-07-27');
		const { sender: firstSender } = fakeSender();
		await sendNewReleaseDigest(db, {} as Env, NOW, firstSender);

		await seedEpisode(db, SHOW, 2, 3, '2026-07-27');
		const { sender, calls } = fakeSender();
		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(result).toEqual({ dueUsers: 1, sent: 1, pruned: 0 });
		expect(calls[0].payload).toMatchObject({
			title: 'Breaking Bad',
			body: 'Season 2, Episode 3 is out',
			url: '/title/show/1396'
		});
	});

	it('does not repeat a grouped push the next day when one more episode lands', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'watching');
		await seedEpisode(db, SHOW, 2, 1, '2026-07-26');
		await seedEpisode(db, SHOW, 2, 2, '2026-07-27');
		await seedEpisode(db, SHOW, 2, 3, '2026-07-27');
		const day1 = await sendNewReleaseDigest(db, {} as Env, NOW, fakeSender().sender);
		expect(day1).toEqual({ dueUsers: 1, sent: 1, pruned: 0 });

		// Episode 4 airs today; 1-3 are still re-candidates from findReleases, but the ledger must exclude them.
		await seedEpisode(db, SHOW, 2, 4, '2026-07-28');
		const NEXT_DAY = new Date('2026-07-28T07:00:00Z');
		const { sender, calls } = fakeSender();
		const day2 = await sendNewReleaseDigest(db, {} as Env, NEXT_DAY, sender);

		expect(day2).toEqual({ dueUsers: 1, sent: 1, pruned: 0 });
		expect(calls).toHaveLength(1);
		expect(calls[0].payload).toMatchObject({
			title: 'Breaking Bad',
			body: 'Season 2, Episode 4 is out',
			url: '/title/show/1396'
		});
		const logged = await db.select().from(notificationLog).where(eq(notificationLog.userId, USER));
		expect(logged).toHaveLength(4);
	});

	it('pushes a tool-free user a summary of what a connected app changed', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'watching');
		await seedApiEvent('tracking.added', SHOW);
		await seedApiEvent('episode.watched', SHOW, { season: 2, episode: 1 });
		await seedApiEvent('episode.watched', SHOW, { season: 2, episode: 2 });
		const { sender, calls } = fakeSender();

		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(result).toEqual({ dueUsers: 1, sent: 1, pruned: 0 });
		expect(calls).toHaveLength(1);
		expect(calls[0].payload).toMatchObject({
			title: 'Library updated',
			body: '3 changes synced from a connected app — Breaking Bad — 3 changes'
		});
	});

	it('announces each API event once, never re-announcing an earlier window', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'watching');
		await seedApiEvent('tracking.added', SHOW);
		const day1 = fakeSender();
		await sendNewReleaseDigest(db, {} as Env, NOW, day1.sender);
		expect(day1.calls).toHaveLength(1);

		// Same run again: the marker already covers event 1.
		const repeat = fakeSender();
		await sendNewReleaseDigest(db, {} as Env, NOW, repeat.sender);
		expect(repeat.calls).toHaveLength(0);

		await seedApiEvent('episode.watched', SHOW, { season: 2, episode: 1 });
		const nextDay = fakeSender();
		await sendNewReleaseDigest(db, {} as Env, new Date('2026-07-28T07:00:00Z'), nextDay.sender);

		expect(nextDay.calls).toHaveLength(1);
		expect(nextDay.calls[0].payload.body).toBe(
			'1 change synced from a connected app — Breaking Bad — 1 episode watched'
		);
	});

	it('says nothing about an event the app itself wrote', async () => {
		await seedSub(db, 'https://push.example/ep-1', MADRID);
		await seedShow(db, SHOW, 'Breaking Bad', 'show/1396', 'watching');
		await db.insert(events).values({
			id: 'evt-app',
			userId: USER,
			sequence: 1,
			type: 'tracking.added',
			entityId: SHOW,
			payload: { status: 'watching' },
			deviceId: 'phone',
			origin: 'app',
			clientCreatedAt: NOW.getTime(),
			serverReceivedAt: NOW
		});
		const { sender, calls } = fakeSender();

		await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(calls).toHaveLength(0);
	});

	it('chunks dueNamedTimezones queries when more than 100 distinct timezones are due', async () => {
		const subRows = Array.from({ length: 120 }, (_, i) => ({
			id: `sub-tz-${i}`,
			userId: USER,
			endpoint: `https://push.example/ep-${i}`,
			p256dh: 'p256',
			auth: 'auth',
			deviceId: `dev-${i}`,
			timezone: `Fallback/Zone-${i}`
		}));
		for (const chunk of chunkBySize(subRows, 8)) {
			await db.insert(pushSubscriptions).values(chunk);
		}

		const { sender } = fakeSender();
		// 09:00 UTC makes every unrecognised timezone (which falls back to UTC) due simultaneously.
		const result = await sendNewReleaseDigest(
			db,
			{} as Env,
			new Date('2026-07-27T09:00:00Z'),
			sender
		);
		expect(result).toEqual({ dueUsers: 1, sent: 0, pruned: 0 });
	});

	it('does not reuse a subscription pruned during release delivery for synced changes', async () => {
		await seedSub(db, 'https://push.example/dead', MADRID);
		await seedSub(db, 'https://push.example/live', MADRID);
		await seedShowEpisode(db, '2026-07-27', 'watching');
		await seedApiEvent('episode.watched', SHOW, { season: 2, episode: 1 });

		const { sender, calls } = fakeSender(new Set(['https://push.example/dead']));
		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);

		expect(result.pruned).toBe(1);
		expect(calls.filter((c) => c.endpoint === 'https://push.example/dead')).toHaveLength(1);
		expect(calls.filter((c) => c.endpoint === 'https://push.example/live')).toHaveLength(2);
	});

	it('isolates per-user errors so one failing user does not abort subsequent users', async () => {
		await db.insert(users).values({ id: 'user-2', email: 'u2@x.com', status: 'enabled' });
		await seedSub(db, 'https://push.example/boom', MADRID);
		await db.insert(pushSubscriptions).values({
			userId: 'user-2',
			endpoint: 'https://push.example/ok',
			p256dh: 'p256',
			auth: 'authsecret',
			deviceId: 'device-2',
			timezone: MADRID,
			createdAt: NOW,
			lastUsedAt: NOW
		});
		await seedShowEpisode(db, '2026-07-27', 'watching');
		await db
			.insert(tracking)
			.values({ id: 'user-2::' + SHOW, userId: 'user-2', mediaId: SHOW, status: 'watching' });

		const delivered: string[] = [];
		const sender: PushSender = {
			async send(target) {
				if (target.endpoint === 'https://push.example/boom') {
					throw new Error('unexpected push error');
				}
				delivered.push(target.endpoint);
				return { ok: true, status: 201, gone: false };
			}
		};

		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);
		expect(result.dueUsers).toBe(2);
		expect(delivered).toEqual(['https://push.example/ok']);
	});

	it('caps total sends per run at DIGEST_MAX_SENDS_PER_RUN', async () => {
		const extraUsers = Array.from({ length: DIGEST_MAX_SENDS_PER_RUN + 5 }, (_, i) => ({
			id: `cap-user-${i}`,
			email: `cap-${i}@x.com`,
			status: 'enabled' as const
		}));
		for (const chunk of chunkBySize(extraUsers, 8)) {
			await db.insert(users).values(chunk);
		}
		const subRows = extraUsers.map((u, i) => ({
			userId: u.id,
			endpoint: `https://push.example/cap-${i}`,
			p256dh: 'p256',
			auth: 'authsecret',
			deviceId: `dev-${i}`,
			timezone: MADRID,
			createdAt: NOW,
			lastUsedAt: NOW
		}));
		for (const chunk of chunkBySize(subRows, 8)) {
			await db.insert(pushSubscriptions).values(chunk);
		}
		await db
			.insert(media)
			.values({ id: SHOW, type: 'show', title: 'Breaking Bad', externalId: 'show/1396' });
		const eventRows = extraUsers.map((u, i) => ({
			id: `evt-cap-${i}`,
			userId: u.id,
			sequence: 1,
			type: 'tracking.added' as const,
			entityId: SHOW,
			payload: { status: 'watching' as const },
			deviceId: 'bridge',
			origin: 'api' as const,
			clientCreatedAt: NOW.getTime(),
			serverReceivedAt: NOW
		}));
		for (const chunk of chunkBySize(eventRows, 8)) {
			await db.insert(events).values(chunk);
		}

		const { sender, calls } = fakeSender();
		const result = await sendNewReleaseDigest(db, {} as Env, NOW, sender);

		expect(calls).toHaveLength(DIGEST_MAX_SENDS_PER_RUN);
		expect(result.sent).toBe(DIGEST_MAX_SENDS_PER_RUN);
	});
});
