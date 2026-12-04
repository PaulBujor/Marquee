/**
 * The one path from an external id to a media id we can act on: an alias if one is stored, otherwise a
 * hydrate that stores it. A miss is never filled in by deriving an id — that id names nobody.
 */
import { resolveMediaId, resolveMediaIdWithType } from './external-ids';
import { parseTmdbExternalId, refreshMedia } from './hydrate';
import type { createDb } from '#lib/server/db/index.js';
import { createTmdbClient, type TmdbClient } from '#lib/server/tmdb/index.js';

type Db = ReturnType<typeof createDb>;
type TmdbResolver = Pick<TmdbClient, 'findByExternalId' | 'getDetails' | 'getSeason'>;

/**
 * Either our media id, or `unresolved`: the id names no single title we could act on (TMDB has never
 * heard of it, or answers with more than one). A TMDB *failure* throws instead, because "no such
 * title" and "ask again later" are different answers to a caller.
 */
export type ResolveMediaResult = { mediaId: string } | { unresolved: true };

const UNRESOLVED: ResolveMediaResult = { unresolved: true };
const EXTERNAL_ID_MAX = 64;
const IMDB_ID_RE = /^tt\d{5,12}$/;

export interface ResolveHydrateOptions {
	/** Called only on a D1 cache miss before calling TMDB; returning false aborts hydration cleanly. */
	canHydrate?: () => boolean;
}

/**
 * `externalId` is either an IMDb id (`tt…`, looked up in TMDB) or our own `<type>/<id>` form; `type` is
 * what the caller declares it is, and an answer of the other type is refused rather than adopted.
 */
export async function resolveMediaIdOrHydrate(
	db: Db,
	tmdb: TmdbResolver,
	{ type, externalId }: { type: 'movie' | 'show'; externalId: string },
	opts?: ResolveHydrateOptions
): Promise<ResolveMediaResult | { capped: true }> {
	if (!externalId || externalId.length > EXTERNAL_ID_MAX) return UNRESOLVED;

	const parsed = parseTmdbExternalId(externalId);
	if (parsed) {
		if (parsed.type !== type) return UNRESOLVED;
		const stored = await resolveMediaId(db, 'tmdb', externalId);
		if (stored) return { mediaId: stored };
		if (opts?.canHydrate && !opts.canHydrate()) return { capped: true };
		return hydrate(db, tmdb, externalId);
	}

	if (!IMDB_ID_RE.test(externalId)) return UNRESOLVED;
	const alias = await resolveMediaIdWithType(db, 'imdb', externalId);
	if (alias) return alias.type === type ? { mediaId: alias.mediaId } : UNRESOLVED;

	if (opts?.canHydrate && !opts.canHydrate()) return { capped: true };
	const found = await tmdb.findByExternalId(externalId);
	const ids = type === 'movie' ? found.movieIds : found.showIds;
	const otherType = type === 'movie' ? found.showIds : found.movieIds;
	// Exactly one title of the declared type and none of the other: anything else is a guess.
	if (ids.length !== 1 || otherType.length > 0) return UNRESOLVED;

	return hydrate(db, tmdb, `${type}/${ids[0]}`);
}

/** `refreshMedia` writes both the TMDB and the IMDb alias, so the next resolve of the same id is a plain hit. */
async function hydrate(
	db: Db,
	tmdb: TmdbResolver,
	externalId: string
): Promise<ResolveMediaResult> {
	const row = await refreshMedia(db, tmdb, 'tmdb', externalId);
	return row ? { mediaId: row.id } : UNRESOLVED;
}

/** Our media ids are UUIDs; anything else in that position is an external id the resolver translates. */
const MEDIA_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An id as a caller addressed it; `unavailable` is our missing configuration, not the caller's id. */
export type TargetMediaResult = ResolveMediaResult | { unavailable: true };

/**
 * The id a caller addressed — ours, an IMDb id, or a bare TMDB id — as the media id to act on. A TMDB
 * failure throws, so "no such title" and "ask again later" stay different answers.
 */
export async function resolveTargetMediaId(
	db: Db,
	apiKey: string | undefined,
	{ type, id }: { type: 'movie' | 'show'; id: string },
	opts?: ResolveHydrateOptions
): Promise<TargetMediaResult> {
	if (MEDIA_ID.test(id)) return { mediaId: id };
	if (!apiKey) return { unavailable: true };
	const res = await resolveMediaIdOrHydrate(
		db,
		createTmdbClient(apiKey),
		{
			type,
			// A bare TMDB id is the numeric half of the `movie/603` form the resolver speaks.
			externalId: /^\d+$/.test(id) ? `${type}/${id}` : id
		},
		opts
	);
	return 'capped' in res ? { unavailable: true } : res;
}
