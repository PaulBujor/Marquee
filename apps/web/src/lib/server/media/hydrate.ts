/** The client sends only identity; the server fetches TMDB, so a client can't inject a shared `linked` row's metadata. */
import { and, eq, or, sql } from 'drizzle-orm';
import {
	credits,
	episodes,
	media,
	seasons,
	type EpisodeRow,
	type Media,
	type SeasonRow
} from '#lib/server/db/schema.js';
import { creditRowsFromDetail, creditSignature, syncCredits, syncProviderPeople } from './credits';
import { writeExternalId } from './external-ids';
import { chunkBySize, chunkRows, D1_MAX_BOUND_PARAMS } from '#lib/server/db/chunk.js';
import { hasDescription } from '#lib/media.js';
import { TmdbError } from '#lib/server/tmdb/client.js';
import { seedMediaId, type MediaProvider } from '#lib/sync/events.js';
import type { createDb } from '#lib/server/db/index.js';
import type { MediaDetail, SeasonDetail, TmdbClient } from '#lib/server/tmdb/index.js';

type Db = ReturnType<typeof createDb>;
type TmdbHydrator = Pick<TmdbClient, 'getDetails' | 'getSeason'>;

/** How long an unsettled title's cache (airing show / unreleased movie) is trusted before a re-pull (12h). */
export const AIRING_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * How long a show's cache is trusted once it looks finished (30 days).
 *
 * TMDB can flip an `Ended` show back to `Returning Series` when it adds a season, and only a fresh pull
 * sees that — with no re-check, a finished show keeps its old episode set (and its stale `inProduction`)
 * forever, so it never reaches Continue Watching. 30 days bounds the extra load to roughly a thirtieth of
 * the show catalog per day through the existing refresh queue, a small fraction of a normal sweep, while
 * anything longer leaves a returning show missing from Continue Watching for weeks.
 */
export const SHOW_RECHECK_MS = 30 * 24 * 60 * 60 * 1000;

// `in_production` is the primary signal; these catch a show between seasons where it has flipped false.
export const AIRING_STATUSES = ['Returning Series', 'In Production', 'Planned', 'Pilot'] as const;
const AIRING_STATUS_SET = new Set<string>(AIRING_STATUSES);

export interface ParsedTmdbExternalId {
	type: 'movie' | 'show';
	tmdbId: number;
}

export function parseTmdbExternalId(externalId: string): ParsedTmdbExternalId | null {
	const match = /^(movie|show)\/(\d+)$/.exec(externalId);
	if (!match) return null;
	return { type: match[1] as 'movie' | 'show', tmdbId: Number(match[2]) };
}

/** A missing date is treated as end of the current year — a concrete horizon to refresh toward. */
export function movieUnreleased(releaseDate: string | null, now: number): boolean {
	const today = new Date(now).toISOString().slice(0, 10);
	// `''` is bad legacy data, not a date: it fails `IS NULL` and sorts as past, so it must read as undated.
	const horizon = releaseDate || `${new Date(now).getUTCFullYear()}-12-31`;
	return horizon >= today;
}

/** `refreshedAt` 0 marks a row that predates the relational model (migration backfill) — always refresh it once. */
export function needsRefresh(row: Media, now: number): boolean {
	// An unavailable title is not stale: it was answered, and re-asking nightly is the loop this state stops.
	if (row.unavailableAt) return false;
	if (row.refreshedAt === 0) return true;
	if (now - row.refreshedAt <= AIRING_TTL_MS) return false;
	if (row.type === 'movie') return movieUnreleased(row.releaseDate, now);
	// A show's airing flags are only as fresh as its last pull, so "finished" alone can't retire it.
	if (now - row.refreshedAt >= SHOW_RECHECK_MS) return true;
	return row.inProduction === true || AIRING_STATUS_SET.has(row.status ?? '');
}

export type SeasonInsert = typeof seasons.$inferInsert;
export type EpisodeInsert = typeof episodes.$inferInsert;

const SEASON_CONTENT_FIELDS = [
	'name',
	'overview',
	'airDate',
	'posterPath',
	'episodeCount'
] as const;
const EPISODE_CONTENT_FIELDS = ['name', 'overview', 'airDate', 'runtime', 'stillPath'] as const;

function contentChanged<K extends string>(
	a: Record<K, unknown>,
	b: Partial<Record<K, unknown>>,
	fields: readonly K[]
): boolean {
	return fields.some((f) => a[f] !== b[f]);
}

export function seasonSignature(
	rows: Pick<SeasonInsert, (typeof SEASON_CONTENT_FIELDS)[number] | 'seasonNumber'>[]
): string {
	return rows
		.map((s) =>
			[
				s.seasonNumber,
				s.name,
				s.overview,
				s.airDate ?? '',
				s.posterPath ?? '',
				s.episodeCount
			].join(':')
		)
		.sort()
		.join('|');
}

export function episodeSignature(
	rows: Pick<
		EpisodeInsert,
		(typeof EPISODE_CONTENT_FIELDS)[number] | 'seasonNumber' | 'episodeNumber'
	>[]
): string {
	return rows
		.map((e) =>
			[
				e.seasonNumber,
				e.episodeNumber,
				e.name,
				e.overview,
				e.airDate ?? '',
				e.runtime ?? '',
				e.stillPath ?? ''
			].join(':')
		)
		.sort()
		.join('|');
}

function toRows(
	id: string,
	provider: MediaProvider,
	externalId: string,
	detail: MediaDetail,
	seasonDetails: SeasonDetail[]
) {
	const scalars = {
		provider,
		externalId,
		type: detail.type,
		title: detail.title,
		// Fold with JS `toLowerCase()` so the degraded search matches the offline client's full-Unicode folding.
		titleNormalized: detail.title.toLowerCase(),
		year: detail.year,
		posterPath: detail.posterPath,
		backdropPath: detail.backdropPath,
		overview: detail.overview,
		genres: detail.genres,
		releaseDate: detail.releaseDate,
		status: detail.status,
		inProduction: detail.inProduction,
		firstAirDate: detail.firstAirDate,
		lastAirDate: detail.lastAirDate
	};
	// The show-detail summary's overview is often blank; the season endpoint's is the real synopsis.
	const seasonOverviewByNumber = new Map(seasonDetails.map((sd) => [sd.seasonNumber, sd.overview]));
	const seasonRows = detail.seasons.map((s) => {
		const detailOverview = seasonOverviewByNumber.get(s.seasonNumber) ?? '';
		return {
			mediaId: id,
			seasonNumber: s.seasonNumber,
			name: s.name,
			overview: hasDescription(detailOverview) ? detailOverview : s.overview,
			airDate: s.airDate,
			posterPath: s.posterPath,
			episodeCount: s.episodeCount
		};
	});
	const episodeRows = seasonDetails.flatMap((sd) =>
		sd.episodes.map((e) => ({
			mediaId: id,
			seasonNumber: sd.seasonNumber,
			episodeNumber: e.episodeNumber,
			name: e.name,
			overview: e.overview,
			airDate: e.airDate,
			runtime: e.runtime,
			stillPath: e.stillPath
		}))
	);
	return { scalars, seasonRows, episodeRows };
}

export async function syncSeasons(
	db: Db,
	id: string,
	oldRows: SeasonRow[],
	newRows: SeasonInsert[]
): Promise<void> {
	const oldByNumber = new Map(oldRows.map((r) => [r.seasonNumber, r]));
	const newNumbers = new Set(newRows.map((r) => r.seasonNumber));

	const toUpsert = newRows.filter((r) => {
		const old = oldByNumber.get(r.seasonNumber);
		return !old || contentChanged(old, r, SEASON_CONTENT_FIELDS);
	});
	const toDelete = oldRows.filter((r) => !newNumbers.has(r.seasonNumber));

	for (const chunk of chunkRows(toUpsert)) {
		await db
			.insert(seasons)
			.values(chunk)
			.onConflictDoUpdate({
				target: [seasons.mediaId, seasons.seasonNumber],
				set: {
					name: sql`excluded.name`,
					overview: sql`excluded.overview`,
					airDate: sql`excluded.air_date`,
					posterPath: sql`excluded.poster_path`,
					episodeCount: sql`excluded.episode_count`
				}
			});
	}
	// One bound mediaId param + one seasonNumber param per deleted row.
	for (const chunk of chunkBySize(toDelete, D1_MAX_BOUND_PARAMS - 1)) {
		await db
			.delete(seasons)
			.where(
				and(
					eq(seasons.mediaId, id),
					or(...chunk.map((r) => eq(seasons.seasonNumber, r.seasonNumber)))
				)
			);
	}
}

export async function syncEpisodes(
	db: Db,
	id: string,
	oldRows: EpisodeRow[],
	newRows: EpisodeInsert[]
): Promise<void> {
	const key = (r: { seasonNumber: number; episodeNumber: number }) =>
		`${r.seasonNumber}:${r.episodeNumber}`;
	const oldByKey = new Map(oldRows.map((r) => [key(r), r]));
	const newKeys = new Set(newRows.map(key));

	const toUpsert = newRows.filter((r) => {
		const old = oldByKey.get(key(r));
		return !old || contentChanged(old, r, EPISODE_CONTENT_FIELDS);
	});
	const toDelete = oldRows.filter((r) => !newKeys.has(key(r)));

	for (const chunk of chunkRows(toUpsert)) {
		await db
			.insert(episodes)
			.values(chunk)
			.onConflictDoUpdate({
				target: [episodes.mediaId, episodes.seasonNumber, episodes.episodeNumber],
				set: {
					name: sql`excluded.name`,
					overview: sql`excluded.overview`,
					airDate: sql`excluded.air_date`,
					runtime: sql`excluded.runtime`,
					stillPath: sql`excluded.still_path`
				}
			});
	}
	// One bound mediaId param + two (season, episode) params per deleted row.
	for (const chunk of chunkBySize(toDelete, Math.floor((D1_MAX_BOUND_PARAMS - 1) / 2))) {
		await db
			.delete(episodes)
			.where(
				and(
					eq(episodes.mediaId, id),
					or(
						...chunk.map((r) =>
							and(
								eq(episodes.seasonNumber, r.seasonNumber),
								eq(episodes.episodeNumber, r.episodeNumber)
							)
						)
					)
				)
			);
	}
}

/** Records a source-side deletion. Client-visible, so it bumps `version`; null when the title was never stored. */
async function markUnavailable(db: Db, existing: Media | null, now: number): Promise<Media | null> {
	if (!existing) return null;
	const unavailableAt = new Date(now);
	const version = existing.version + 1;
	await db.update(media).set({ unavailableAt, version }).where(eq(media.id, existing.id));
	return { ...existing, unavailableAt, version };
}

/** Bounds upstream season fan-out so long-running shows stay within TMDB and Worker limits. */
const SEASON_FETCH_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T) => Promise<R>
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workerCount = Math.min(concurrency, items.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (next < items.length) {
				const index = next++;
				results[index] = await fn(items[index]);
			}
		})
	);
	return results;
}

/** **Throws** when TMDB fails, so a caller can tell a real refresh from a no-op and retry; `force` re-pulls within the TTL. */
export async function refreshMedia(
	db: Db,
	tmdb: TmdbHydrator,
	provider: MediaProvider,
	externalId: string,
	now: number = Date.now(),
	force = false
): Promise<Media | null> {
	if (provider !== 'tmdb') return null;
	const parsed = parseTmdbExternalId(externalId);
	if (!parsed) return null;

	const id = seedMediaId(provider, externalId);
	const existingRows = await db.select().from(media).where(eq(media.id, id)).limit(1);
	const existing = existingRows[0] ?? null;
	if (existing && !force && !needsRefresh(existing, now)) return existing;

	// Don't swallow a failure: returning the stored row would look like a successful no-op, so the queue consumer would ack a title it never refreshed.
	let detail: MediaDetail;
	try {
		detail = await tmdb.getDetails(parsed.type, parsed.tmdbId);
	} catch (err) {
		// A 404 is an answer, not a failure: TMDB no longer has the title, so it's recorded and acked, not retried.
		if (err instanceof TmdbError && err.status === 404) return markUnavailable(db, existing, now);
		console.error(`refreshMedia: getDetails failed for ${externalId}`, err);
		throw err;
	}

	// Rethrow a season failure — otherwise the show persists with zero episodes.
	const seasonDetails: SeasonDetail[] =
		detail.type === 'show'
			? await mapWithConcurrency(detail.seasons, SEASON_FETCH_CONCURRENCY, async (s) => {
					try {
						return await tmdb.getSeason(parsed.tmdbId, s.seasonNumber);
					} catch (err) {
						console.error(
							`refreshMedia: getSeason failed for ${externalId} s${s.seasonNumber}`,
							err
						);
						throw err;
					}
				})
			: [];

	const { scalars, seasonRows, episodeRows } = toRows(
		id,
		provider,
		externalId,
		detail,
		seasonDetails
	);
	// A show with seasons but no episodes is anomalous (all seasons genuinely empty is rare).
	if (detail.type === 'show' && detail.seasons.length > 0 && episodeRows.length === 0) {
		console.warn(
			`refreshMedia: ${externalId} hydrated with ${detail.seasons.length} seasons but 0 episodes`
		);
	}

	const { personRows, creditRows } = creditRowsFromDetail(id, detail);
	await syncProviderPeople(db, personRows);

	if (!existing) {
		const inserted = await db
			.insert(media)
			.values({
				id,
				...scalars,
				source: 'linked',
				version: 1,
				refreshedAt: 0,
				imdbCheckedAt: null
			})
			.onConflictDoNothing()
			.returning({ id: media.id });
		if (inserted.length > 0) {
			if (detail.type === 'show') {
				await syncSeasons(db, id, [], seasonRows);
				await syncEpisodes(db, id, [], episodeRows);
			}
			await syncCredits(db, id, creditRows);
			// Stamp freshness only after child tables land so a mid-way error leaves the row eligible for retry.
			await db
				.update(media)
				.set({ refreshedAt: now, imdbCheckedAt: now })
				.where(and(eq(media.id, id), eq(media.refreshedAt, 0)));
		}
	} else {
		const oldSeasons: SeasonRow[] =
			detail.type === 'show' ? await db.select().from(seasons).where(eq(seasons.mediaId, id)) : [];
		const oldEpisodes: EpisodeRow[] =
			detail.type === 'show'
				? await db.select().from(episodes).where(eq(episodes.mediaId, id))
				: [];
		const oldCredits = await db.select().from(credits).where(eq(credits.mediaId, id));
		const changed =
			existing.unavailableAt !== null ||
			existing.title !== scalars.title ||
			existing.year !== scalars.year ||
			existing.posterPath !== scalars.posterPath ||
			existing.backdropPath !== scalars.backdropPath ||
			existing.overview !== scalars.overview ||
			JSON.stringify(existing.genres ?? []) !== JSON.stringify(scalars.genres ?? []) ||
			existing.status !== scalars.status ||
			existing.inProduction !== scalars.inProduction ||
			existing.firstAirDate !== scalars.firstAirDate ||
			existing.lastAirDate !== scalars.lastAirDate ||
			existing.releaseDate !== scalars.releaseDate ||
			seasonSignature(oldSeasons) !== seasonSignature(seasonRows) ||
			episodeSignature(oldEpisodes) !== episodeSignature(episodeRows) ||
			creditSignature(oldCredits) !== creditSignature(creditRows);
		// Children first: if that throws, the row keeps its old `refreshedAt`, so the next sync retries rather than being stamped fresh-but-empty.
		if (detail.type === 'show') {
			await syncSeasons(db, id, oldSeasons, seasonRows);
			await syncEpisodes(db, id, oldEpisodes, episodeRows);
		}
		await syncCredits(db, id, creditRows);
		// Compare-and-set on `refreshedAt`: the loser of two concurrent consumers matches no row and is a no-op, so it can't overwrite the winner's version bump.
		await db
			.update(media)
			.set({
				...scalars,
				// Preserve the source (a linked row stays linked) and the event↔media LWW clock.
				source: existing.source,
				updatedAt: existing.updatedAt,
				refreshedAt: now,
				// A successful pull proves the title is back.
				unavailableAt: null,
				// Reaching TMDB answered the IMDb question, whatever the answer was; a failed refresh never gets here.
				imdbCheckedAt: now,
				version: changed ? existing.version + 1 : existing.version
			})
			.where(and(eq(media.id, id), eq(media.refreshedAt, existing.refreshedAt)));
	}

	// Identity from the payload we already have — no second TMDB call. Both writes are append-only and idempotent.
	await writeExternalId(db, id, provider, externalId);
	if (detail.imdbId) await writeExternalId(db, id, 'imdb', detail.imdbId);

	const stored = await db.select().from(media).where(eq(media.id, id)).limit(1);
	return stored[0] ?? null;
}
