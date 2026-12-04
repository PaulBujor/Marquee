import { and, desc, eq, gt, gte, inArray, isNull, like, lte, min } from 'drizzle-orm';
import {
	episodes as episodesTable,
	episodeWatches as episodeWatchesTable,
	events as eventsTable,
	media as mediaTable,
	notificationLog,
	pushSubscriptions,
	tracking as trackingTable,
	type PushSubscriptionRow
} from '#lib/server/db/schema.js';
import { parseTmdbExternalId } from '#lib/server/media/hydrate.js';
import { createPushSender, type PushSender, type PushPayload } from './index';
import { chunkIds, chunkRows } from '#lib/server/db/chunk.js';
import type { createDb } from '#lib/server/db/index.js';

type Db = ReturnType<typeof createDb>;

/** Notifications go out at 9AM the user's local time. */
export const SEND_HOUR = 9;
/** How many days back a release still counts as "new" — covers a missed run or a late-day air without back-filling a catalogue. */
export const GRACE_DAYS = 2;
const SPECIALS_SEASON = 0;
/** Not `completed` / `did_not_finish`. */
const ACTIVE_STATUSES = ['want_to_watch', 'watching'] as const;
/** `completed` is included here; {@link selectNotifiableEpisodes} decides per row. */
const ACTIVE_SHOW_STATUSES = ['want_to_watch', 'watching', 'completed'] as const;

// Serial sends, so an unbounded run exceeds the Worker's CPU/subrequest budget and silently drops whoever came last.
export const DIGEST_MAX_USERS_PER_RUN = 200;
export const DIGEST_MAX_SENDS_PER_RUN = 40;
/** Past this many changed titles the sync summary names none of them. */
const SYNCED_TITLE_CAP = 25;
/** How many changed titles a small sync summary names. */
const SYNCED_EXAMPLES = 2;
/** `notification_log` rows for announced sync windows are keyed `<prefix><userId>::<sequence>`; see {@link syncedMarkerId}. */
const SYNCED_MARKER_PREFIX = 'synced::';

/** The user's local date (`YYYY-MM-DD`) and hour (0–23) for `now`, or a UTC fallback on a bad tz. */
export function localDateHour(now: Date, timeZone: string | null): { date: string; hour: number } {
	try {
		const parts = new Intl.DateTimeFormat('en-CA', {
			timeZone: timeZone ?? 'UTC',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			hourCycle: 'h23'
		}).formatToParts(now);
		const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
		return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
	} catch {
		const iso = now.toISOString();
		return { date: iso.slice(0, 10), hour: now.getUTCHours() };
	}
}

function subtractDays(isoDate: string, days: number): string {
	const d = new Date(`${isoDate}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() - days);
	return d.toISOString().slice(0, 10);
}

function titleUrl(externalId: string | null): string {
	if (!externalId) return '/';
	const parsed = parseTmdbExternalId(externalId);
	return parsed ? `/title/${parsed.type}/${parsed.tmdbId}` : '/';
}

interface ReleaseItem {
	/** Ledger key — deterministic per (user, release). */
	key: string;
	mediaId: string;
	kind: 'episode' | 'movie';
	title: string;
	externalId: string | null;
	season?: number;
	episode?: number;
	epName?: string | null;
}

interface ReleaseGroup {
	payload: PushPayload;
	items: ReleaseItem[];
}

// `did_not_finish` never qualifies, and `want_to_watch` must earn it: `tracking.status` lags until episode metadata lands.
export function selectNotifiableEpisodes<
	T extends { mediaId: string; airDate: string | null; status: string }
>(
	rows: T[],
	watchedMediaIds: ReadonlySet<string>,
	premiereAirDate: ReadonlyMap<string, string>
): T[] {
	return rows.filter((row) => {
		if (row.status === 'did_not_finish') return false;
		if (row.status !== 'want_to_watch') return true;
		return (
			watchedMediaIds.has(row.mediaId) ||
			(row.airDate !== null && premiereAirDate.get(row.mediaId) === row.airDate)
		);
	});
}

async function findWatchedShows(db: Db, userId: string): Promise<Set<string>> {
	const rows = await db
		.selectDistinct({ mediaId: episodeWatchesTable.mediaId })
		.from(episodeWatchesTable)
		.where(and(eq(episodeWatchesTable.userId, userId), eq(episodeWatchesTable.watched, true)));
	return new Set(rows.map((r) => r.mediaId));
}

/** Earliest air date per show, ignoring specials (one can precede the real premiere). */
async function findPremiereAirDates(db: Db, mediaIds: string[]): Promise<Map<string, string>> {
	const premieres = new Map<string, string>();
	for (const chunk of chunkIds(mediaIds)) {
		const rows = await db
			.select({ mediaId: episodesTable.mediaId, airDate: min(episodesTable.airDate) })
			.from(episodesTable)
			.where(
				and(
					inArray(episodesTable.mediaId, chunk),
					gte(episodesTable.seasonNumber, SPECIALS_SEASON + 1)
				)
			)
			.groupBy(episodesTable.mediaId);
		for (const r of rows) if (r.airDate !== null) premieres.set(r.mediaId, r.airDate);
	}
	return premieres;
}

async function findReleases(
	db: Db,
	userId: string,
	from: string,
	to: string
): Promise<ReleaseItem[]> {
	const items: ReleaseItem[] = [];

	const episodeRows = await db
		.select({
			mediaId: trackingTable.mediaId,
			season: episodesTable.seasonNumber,
			episode: episodesTable.episodeNumber,
			epName: episodesTable.name,
			airDate: episodesTable.airDate,
			status: trackingTable.status,
			title: mediaTable.title,
			externalId: mediaTable.externalId
		})
		.from(trackingTable)
		.innerJoin(episodesTable, eq(episodesTable.mediaId, trackingTable.mediaId))
		.innerJoin(mediaTable, eq(mediaTable.id, trackingTable.mediaId))
		.where(
			and(
				eq(trackingTable.userId, userId),
				eq(trackingTable.removed, false),
				inArray(trackingTable.status, [...ACTIVE_SHOW_STATUSES]),
				// Provider-backed only: a custom entry's synthesized air dates would announce episodes the user just typed in.
				eq(mediaTable.source, 'linked'),
				gte(episodesTable.seasonNumber, SPECIALS_SEASON + 1),
				gte(episodesTable.airDate, from),
				lte(episodesTable.airDate, to)
			)
		);

	const undecided = [
		...new Set(episodeRows.filter((r) => r.status === 'want_to_watch').map((r) => r.mediaId))
	];
	const notifiableEpisodes = undecided.length
		? selectNotifiableEpisodes(
				episodeRows,
				await findWatchedShows(db, userId),
				await findPremiereAirDates(db, undecided)
			)
		: episodeRows;

	for (const r of notifiableEpisodes) {
		items.push({
			key: `${userId}::${r.mediaId}::s${r.season}e${r.episode}`,
			mediaId: r.mediaId,
			kind: 'episode',
			title: r.title,
			externalId: r.externalId,
			season: r.season,
			episode: r.episode,
			epName: r.epName
		});
	}

	const movieRows = await db
		.select({
			mediaId: mediaTable.id,
			title: mediaTable.title,
			externalId: mediaTable.externalId
		})
		.from(trackingTable)
		.innerJoin(mediaTable, eq(mediaTable.id, trackingTable.mediaId))
		.where(
			and(
				eq(trackingTable.userId, userId),
				eq(trackingTable.removed, false),
				inArray(trackingTable.status, [...ACTIVE_STATUSES]),
				eq(mediaTable.type, 'movie'),
				// Same rule as above: a custom movie has no release date, but that's an accident of the writer, not a guarantee.
				eq(mediaTable.source, 'linked'),
				gte(mediaTable.releaseDate, from),
				lte(mediaTable.releaseDate, to)
			)
		);

	for (const r of movieRows) {
		items.push({
			key: `${userId}::${r.mediaId}::release`,
			mediaId: r.mediaId,
			kind: 'movie',
			title: r.title,
			externalId: r.externalId
		});
	}

	return items;
}

async function filterUnsent(db: Db, items: ReleaseItem[]): Promise<ReleaseItem[]> {
	const keys = items.map((i) => i.key);
	const sent = new Set<string>();
	for (const chunk of chunkIds(keys)) {
		const rows = await db
			.select({ id: notificationLog.id })
			.from(notificationLog)
			.where(inArray(notificationLog.id, chunk));
		for (const row of rows) sent.add(row.id);
	}
	return items.filter((i) => !sent.has(i.key));
}

function singleItemPayload(item: ReleaseItem): PushPayload {
	const url = titleUrl(item.externalId);
	if (item.kind === 'movie') {
		return { title: item.title, body: 'Out now', url, tag: `${item.mediaId}::release` };
	}
	return {
		title: item.title,
		body: `Season ${item.season}, Episode ${item.episode}${item.epName ? `: ${item.epName}` : ''} is out`,
		url,
		tag: `${item.mediaId}::s${item.season}e${item.episode}`
	};
}

export interface SyncedTitleChange {
	entityId: string;
	title: string | null;
	externalId: string | null;
	changes: number;
	/** `episode.watched` among `changes` — an `episode.unwatched` is a change but not a watch. */
	watchedEpisodes: number;
}

function syncedExample(change: SyncedTitleChange): string {
	const plural = change.changes === 1 ? '' : 's';
	return change.watchedEpisodes === change.changes
		? `${change.title} — ${change.changes} episode${plural} watched`
		: `${change.title} — ${change.changes} change${plural}`;
}

/**
 * One push describing everything a connected app changed, or null when nothing did. Wording stays
 * "a connected app": `origin: 'api'` is any API client, and a token's label is free text.
 */
export function summariseSyncedChanges(changes: SyncedTitleChange[]): PushPayload | null {
	if (changes.length === 0) return null;

	const url = changes.length === 1 ? titleUrl(changes[0].externalId) : '/';
	if (changes.length > SYNCED_TITLE_CAP) {
		return {
			title: 'Library updated',
			body: `${SYNCED_TITLE_CAP}+ titles updated from a connected app`,
			url,
			tag: 'digest::synced'
		};
	}

	const total = changes.reduce((sum, change) => sum + change.changes, 0);
	const summary = `${total} change${total === 1 ? '' : 's'} synced from a connected app`;
	const examples = [...changes]
		.sort((a, b) => b.changes - a.changes)
		.filter((change) => change.title !== null)
		.slice(0, SYNCED_EXAMPLES)
		.map(syncedExample);
	return {
		title: 'Library updated',
		body: examples.length > 0 ? `${summary} — ${examples.join('; ')}` : summary,
		url,
		tag: 'digest::synced'
	};
}

/**
 * Everything an API client wrote since the last announced window. Any route under `/api/v1` stamps
 * `origin: 'api'`, so this needs nothing from the client that made the change.
 */
async function findSyncedChanges(
	db: Db,
	userId: string,
	afterSequence: number
): Promise<{ titles: SyncedTitleChange[]; lastSequence: number }> {
	const rows = await db
		.select({
			sequence: eventsTable.sequence,
			entityId: eventsTable.entityId,
			type: eventsTable.type,
			title: mediaTable.title,
			externalId: mediaTable.externalId
		})
		.from(eventsTable)
		// A deleted title still counts as a change; it just can't be named.
		.leftJoin(mediaTable, eq(mediaTable.id, eventsTable.entityId))
		.where(
			and(
				eq(eventsTable.userId, userId),
				eq(eventsTable.origin, 'api'),
				gt(eventsTable.sequence, afterSequence)
			)
		);

	const titles = new Map<string, SyncedTitleChange>();
	let lastSequence = afterSequence;
	for (const row of rows) {
		lastSequence = Math.max(lastSequence, row.sequence);
		const change = titles.get(row.entityId) ?? {
			entityId: row.entityId,
			title: row.title,
			externalId: row.externalId,
			changes: 0,
			watchedEpisodes: 0
		};
		change.changes += 1;
		if (row.type === 'episode.watched') change.watchedEpisodes += 1;
		titles.set(row.entityId, change);
	}
	return { titles: [...titles.values()], lastSequence };
}

// Zero-padded so the text primary key's max is the numeric max.
function syncedMarkerId(userId: string, sequence: number): string {
	return `${SYNCED_MARKER_PREFIX}${userId}::${String(sequence).padStart(12, '0')}`;
}

/** Highest event sequence already announced to this user; 0 means nothing yet. */
async function lastAnnouncedSequence(db: Db, userId: string): Promise<number> {
	const [row] = await db
		.select({ id: notificationLog.id })
		.from(notificationLog)
		.where(
			and(eq(notificationLog.userId, userId), like(notificationLog.id, `${SYNCED_MARKER_PREFIX}%`))
		)
		.orderBy(desc(notificationLog.id))
		.limit(1);
	return row ? Number(row.id.slice(row.id.lastIndexOf(':') + 1)) : 0;
}

interface Delivery {
	delivered: boolean;
	sent: number;
	pruned: number;
	prunedIds: string[];
}

// Serial per subscription, so one gone endpoint is pruned without starving the others.
async function deliver(
	db: Db,
	subs: PushSubscriptionRow[],
	payload: PushPayload,
	sender: PushSender,
	budget: { remaining: number }
): Promise<Delivery> {
	const outcome: Delivery = { delivered: false, sent: 0, pruned: 0, prunedIds: [] };
	for (const sub of subs) {
		if (budget.remaining <= 0) break;
		budget.remaining -= 1;
		const result = await sender.send(
			{ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
			payload
		);
		if (result.ok) {
			outcome.delivered = true;
			outcome.sent += 1;
		} else if (result.gone) {
			await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id));
			outcome.pruned += 1;
			outcome.prunedIds.push(sub.id);
		}
	}
	return outcome;
}

function groupReleases(items: ReleaseItem[]): ReleaseGroup[] {
	if (items.length === 0) return [];

	const byMedia = new Map<string, ReleaseItem[]>();
	for (const item of items) {
		const group = byMedia.get(item.mediaId) ?? [];
		group.push(item);
		byMedia.set(item.mediaId, group);
	}

	if (byMedia.size > 1) {
		const total = items.length;
		return [
			{
				payload: {
					title: 'New releases',
					// `/timeline` shows only strictly-future releases, so it would never hold the items this push is about; `/` does.
					body: `${total} new release${total === 1 ? '' : 's'} across ${byMedia.size} titles`,
					url: '/',
					tag: 'digest::summary'
				},
				items
			}
		];
	}

	const [[mediaId, group]] = byMedia;
	if (group.length === 1) {
		return [{ payload: singleItemPayload(group[0]), items: group }];
	}

	const first = group[0];
	return [
		{
			payload: {
				title: first.title,
				body: `${group.length} new episodes`,
				url: titleUrl(first.externalId),
				tag: `${mediaId}::digest`
			},
			items: group
		}
	];
}

export interface DigestSummary {
	dueUsers: number;
	sent: number;
	pruned: number;
}

// Runs hourly; timezone is taken from the most-recently-used due subscription, an accepted multi-device-across-zones edge case.
export async function sendNewReleaseDigest(
	db: Db,
	env: Env,
	now: Date,
	sender: PushSender = createPushSender(env)
): Promise<DigestSummary> {
	// Distinct timezones stay small and roughly constant, unlike subscription rows.
	const timezonesInUse = await db
		.selectDistinct({ timezone: pushSubscriptions.timezone })
		.from(pushSubscriptions);
	const dueTimezones = timezonesInUse
		.map((row) => row.timezone)
		.filter((timezone) => localDateHour(now, timezone).hour === SEND_HOUR);
	if (dueTimezones.length === 0) return { dueUsers: 0, sent: 0, pruned: 0 };

	const dueNamedTimezones = dueTimezones.filter((tz): tz is string => tz !== null);
	const candidateQueries = [
		...chunkIds(dueNamedTimezones).map((tzChunk) => inArray(pushSubscriptions.timezone, tzChunk)),
		...(dueTimezones.includes(null) ? [isNull(pushSubscriptions.timezone)] : [])
	];

	// Two passes, so the hourly run doesn't pull every device's key material to discard 23/24 of it.
	const candidates: { userId: string; timezone: string | null; lastUsedAt: Date }[] = [];
	for (const condition of candidateQueries) {
		const rows = await db
			.select({
				userId: pushSubscriptions.userId,
				timezone: pushSubscriptions.timezone,
				lastUsedAt: pushSubscriptions.lastUsedAt
			})
			.from(pushSubscriptions)
			.where(condition);
		candidates.push(...rows);
	}
	if (candidates.length === 0) return { dueUsers: 0, sent: 0, pruned: 0 };

	const tzByUser = new Map<string, { timezone: string | null; lastUsedAt: Date }>();
	for (const row of candidates) {
		const current = tzByUser.get(row.userId);
		if (!current || row.lastUsedAt > current.lastUsedAt) {
			tzByUser.set(row.userId, { timezone: row.timezone, lastUsedAt: row.lastUsedAt });
		}
	}

	const due: { userId: string; date: string }[] = [];
	for (const [userId, { timezone }] of tzByUser) {
		const { date, hour } = localDateHour(now, timezone);
		if (hour === SEND_HOUR) due.push({ userId, date });
	}
	if (due.length === 0) return { dueUsers: 0, sent: 0, pruned: 0 };

	const batch = due.slice(0, DIGEST_MAX_USERS_PER_RUN);
	if (due.length > batch.length) {
		console.warn(
			`cron: notifications — ${due.length} users due, capping at ${DIGEST_MAX_USERS_PER_RUN}; the rest roll to the next run`
		);
	}

	const subsByUser = new Map<string, PushSubscriptionRow[]>();
	for (const ids of chunkIds(batch.map((d) => d.userId))) {
		const rows = await db
			.select()
			.from(pushSubscriptions)
			.where(inArray(pushSubscriptions.userId, ids));
		for (const row of rows) {
			const list = subsByUser.get(row.userId) ?? [];
			list.push(row);
			subsByUser.set(row.userId, list);
		}
	}

	let dueUsers = 0;
	let sent = 0;
	let pruned = 0;
	const budget = { remaining: DIGEST_MAX_SENDS_PER_RUN };

	for (const { userId, date } of batch) {
		if (budget.remaining <= 0) {
			console.warn(
				`cron: notifications — reached ${DIGEST_MAX_SENDS_PER_RUN} send cap; remaining users wait for the next run`
			);
			break;
		}
		let activeSubs = subsByUser.get(userId);
		if (!activeSubs || activeSubs.length === 0) continue; // unsubscribed between the two passes
		dueUsers += 1;

		try {
			const from = subtractDays(date, GRACE_DAYS);
			const fresh = await filterUnsent(db, await findReleases(db, userId, from, date));

			for (const group of groupReleases(fresh)) {
				if (activeSubs.length === 0 || budget.remaining <= 0) break;
				const delivery = await deliver(db, activeSubs, group.payload, sender, budget);
				sent += delivery.sent;
				pruned += delivery.pruned;
				if (delivery.prunedIds.length > 0) {
					const gone = new Set(delivery.prunedIds);
					activeSubs = activeSubs.filter((s) => !gone.has(s.id));
				}
				// Per-release ledger writes: a later run finding one more episode must not re-notify the rest of the group.
				if (delivery.delivered) {
					const rows = group.items.map((item) => ({ id: item.key, userId, sentAt: now }));
					for (const chunk of chunkRows(rows)) {
						await db.insert(notificationLog).values(chunk).onConflictDoNothing();
					}
				}
			}

			if (activeSubs.length === 0 || budget.remaining <= 0) continue;

			// One push per window whatever the volume: the marker is the last event sequence announced.
			const synced = await findSyncedChanges(db, userId, await lastAnnouncedSequence(db, userId));
			const payload = summariseSyncedChanges(synced.titles);
			if (payload) {
				const delivery = await deliver(db, activeSubs, payload, sender, budget);
				sent += delivery.sent;
				pruned += delivery.pruned;
				if (delivery.delivered) {
					await db
						.insert(notificationLog)
						.values({ id: syncedMarkerId(userId, synced.lastSequence), userId, sentAt: now })
						.onConflictDoNothing();
				}
			}
		} catch (err) {
			console.error('cron: notifications user failed:', userId, err);
		}
	}

	return { dueUsers, sent, pruned };
}
