/** The only way a provider id becomes our media id: a stored alias, never a derivation. */
import { and, eq, inArray } from 'drizzle-orm';
import { media, mediaExternalIds } from '#lib/server/db/schema.js';
import { chunkIds } from '#lib/server/db/chunk.js';
import type { createDb } from '#lib/server/db/index.js';
import type { ExternalIdProvider } from '#lib/sync/events.js';

type Db = ReturnType<typeof createDb>;

/**
 * The media id a stored alias names, or null when no alias does.
 *
 * A miss is a miss: this never falls back to the id `(provider, externalId)` would derive to. A
 * derived id is a title nobody has stored, and a caller that treated it as one would report
 * success for a title it never hydrated.
 */
export async function resolveMediaId(
	db: Db,
	provider: ExternalIdProvider,
	externalId: string
): Promise<string | null> {
	const [row] = await db
		.select({ mediaId: mediaExternalIds.mediaId })
		.from(mediaExternalIds)
		.where(
			and(eq(mediaExternalIds.provider, provider), eq(mediaExternalIds.externalId, externalId))
		)
		.limit(1);
	return row?.mediaId ?? null;
}

/** Alias lookup paired with the target's stored media type so callers can refuse type mismatches on cache hits. */
export async function resolveMediaIdWithType(
	db: Db,
	provider: ExternalIdProvider,
	externalId: string
): Promise<{ mediaId: string; type: 'movie' | 'show' } | null> {
	const [row] = await db
		.select({ mediaId: mediaExternalIds.mediaId, type: media.type })
		.from(mediaExternalIds)
		.innerJoin(media, eq(mediaExternalIds.mediaId, media.id))
		.where(
			and(eq(mediaExternalIds.provider, provider), eq(mediaExternalIds.externalId, externalId))
		)
		.limit(1);
	return row ?? null;
}

/** Batch alias resolution for refs sharing a provider, chunked under D1's bound-parameter cap. */
export async function resolveMediaIds(
	db: Db,
	provider: ExternalIdProvider,
	externalIds: string[]
): Promise<Map<string, string>> {
	const unique = [...new Set(externalIds)];
	const resolved = new Map<string, string>();
	for (const chunk of chunkIds(unique)) {
		const rows = await db
			.select({ externalId: mediaExternalIds.externalId, mediaId: mediaExternalIds.mediaId })
			.from(mediaExternalIds)
			.where(
				and(eq(mediaExternalIds.provider, provider), inArray(mediaExternalIds.externalId, chunk))
			);
		for (const row of rows) resolved.set(row.externalId, row.mediaId);
	}
	return resolved;
}

/**
 * Records that `mediaId` is known by `(provider, externalId)`.
 *
 * An alias that already exists is left untouched rather than updated — aliases are append-only, so
 * a write can never take an external id away from the title a link gave it to, and re-running a
 * backfill is a no-op. A conflicting `(provider, external_id)` is tolerated by that same rule, not
 * by the caller checking first.
 */
export async function writeExternalId(
	db: Db,
	mediaId: string,
	provider: ExternalIdProvider,
	externalId: string
): Promise<void> {
	await db.insert(mediaExternalIds).values({ mediaId, provider, externalId }).onConflictDoNothing();
}
