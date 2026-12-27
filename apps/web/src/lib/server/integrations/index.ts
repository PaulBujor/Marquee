import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { chunkIds, chunkRows } from '#lib/server/db/chunk.js';
import type { createDb } from '#lib/server/db/index.js';
import {
	apiTokens,
	events,
	INTEGRATION_ACTIONS,
	INTEGRATION_DIRECTIONS,
	INTEGRATION_STATUSES,
	integrationActivity,
	integrationInstances,
	media,
	mediaExternalIds,
	type IntegrationAction,
	type IntegrationConflict,
	type IntegrationCounts,
	type IntegrationDirection,
	type IntegrationStatus
} from '#lib/server/db/schema.js';
import type { EventPayload } from '#lib/sync/events.js';

type Db = ReturnType<typeof createDb>;

export const INTEGRATION_INSTANCES_MAX = 20;
export const INTEGRATION_ACTIVITY_MAX = 150;
export const INTEGRATION_CONFLICTS_MAX = 20;
export const INTEGRATION_REPORT_ACTIVITY_MAX = 30;
export const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

const DEFAULT_ACTIVITY_LIMIT = 50;
const MAX_ACTIVITY_LIMIT = 100;
const TMDB_EXTERNAL_ID = /^(?:movie|show)\/(\d+)$/;

const timestampInput = z
	.union([z.number().int().nonnegative(), z.string().datetime({ offset: true })])
	.nullable()
	.optional();

const countsSchema = z.object({
	applied: z.number().int().nonnegative(),
	created: z.number().int().nonnegative(),
	conflicted: z.number().int().nonnegative(),
	skipped: z.number().int().nonnegative()
});

const conflictSchema = z.object({
	id: z.string().trim().min(1).max(128),
	reason: z.string().trim().min(1).max(128)
});

const activityItemSchema = z.object({
	direction: z.enum(INTEGRATION_DIRECTIONS),
	action: z.enum(INTEGRATION_ACTIONS),
	mediaId: z.string().trim().min(1).max(128).nullable().optional(),
	externalId: z.string().trim().min(1).max(128).nullable().optional(),
	title: z.string().trim().min(1).max(200).nullable().optional(),
	detail: z.string().trim().min(1).max(200).nullable().optional(),
	occurredAt: timestampInput
});

export const integrationReportSchema = z.object({
	provider: z
		.string()
		.trim()
		.min(1)
		.max(40)
		.regex(/^[a-z0-9_-]+$/i, 'Provider must contain only letters, numbers, dashes, or underscores'),
	instanceId: z.string().trim().min(1).max(64),
	status: z.enum(INTEGRATION_STATUSES),
	createdAt: timestampInput,
	lastProbeAt: timestampInput,
	lastRunAt: timestampInput,
	lastAppliedAt: timestampInput,
	lastCounts: countsSchema.nullable().optional(),
	lastError: z.string().trim().max(300).nullable().optional(),
	conflicts: z.array(conflictSchema).max(INTEGRATION_CONFLICTS_MAX).optional(),
	activity: z.array(activityItemSchema).max(INTEGRATION_REPORT_ACTIVITY_MAX).optional()
});

export type IntegrationReportInput = z.infer<typeof integrationReportSchema>;

export interface IntegrationInstanceSummary {
	id: string;
	provider: string;
	instanceId: string;
	apiTokenId: string | null;
	tokenLabel: string | null;
	tokenRevokedAt: number | null;
	status: IntegrationStatus;
	lastProbeAt: number | null;
	lastRunAt: number | null;
	lastAppliedAt: number | null;
	lastCounts: IntegrationCounts | null;
	lastError: string | null;
	conflicts: IntegrationConflict[];
	syncRequestedAt: number | null;
	createdAt: number | null;
	updatedAt: number;
}

export interface IntegrationActivitySummary {
	id: string;
	direction: IntegrationDirection;
	action: IntegrationAction;
	provider: string;
	instanceId: string | null;
	tokenLabel: string | null;
	mediaId: string | null;
	externalId: string | null;
	title: string | null;
	mediaType: 'movie' | 'show' | null;
	tmdbId: number | null;
	detail: string | null;
	occurredAt: number;
}

export interface IntegrationActivityPagination {
	page: number;
	pageSize: number;
	total: number;
	totalPages: number;
}

export interface IntegrationsOverview {
	instances: IntegrationInstanceSummary[];
	duplicateProviders: string[];
	activity: IntegrationActivitySummary[];
	pagination: IntegrationActivityPagination;
}

export interface IntegrationsOverviewFilters {
	direction?: IntegrationDirection;
	action?: IntegrationAction;
	provider?: string;
	page?: number;
	limit?: number;
}

function toDate(value: number | string | null | undefined): Date | null {
	if (value === null || value === undefined) return null;
	const ms = typeof value === 'number' ? value : Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms) : null;
}

function parseTmdbNumericId(provider: string, externalId: string | null): number | null {
	if (provider !== 'tmdb' || !externalId) return null;
	const match = TMDB_EXTERNAL_ID.exec(externalId);
	return match ? Number(match[1]) : null;
}

function formatEpisodeCode(season: number, episode: number): string {
	return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

function formatStatusLabel(status: string): string {
	switch (status) {
		case 'want_to_watch':
			return 'Want to watch';
		case 'watching':
			return 'Watching';
		case 'completed':
			return 'Completed';
		case 'did_not_finish':
			return 'Did not finish';
		default:
			return status;
	}
}

function mapApiEvent(
	type: string,
	payload: EventPayload
): { action: IntegrationAction; detail: string | null } {
	switch (type) {
		case 'tracking.added':
			return {
				action: 'added',
				detail:
					'status' in payload && typeof payload.status === 'string'
						? formatStatusLabel(payload.status)
						: null
			};
		case 'tracking.removed':
			return { action: 'removed', detail: 'Removed from library' };
		case 'episode.watched':
			return {
				action: 'watched',
				detail:
					'season' in payload && 'episode' in payload
						? formatEpisodeCode(payload.season, payload.episode)
						: null
			};
		case 'episode.unwatched':
			return {
				action: 'unwatched',
				detail:
					'season' in payload && 'episode' in payload
						? formatEpisodeCode(payload.season, payload.episode)
						: null
			};
		case 'tracking.status_changed': {
			const status =
				'status' in payload && typeof payload.status === 'string' ? payload.status : '';
			return {
				action: status === 'completed' ? 'watched' : 'updated',
				detail: status ? formatStatusLabel(status) : null
			};
		}
		case 'tracking.rated':
			return {
				action: 'updated',
				detail:
					'rating' in payload
						? payload.rating === null
							? 'Cleared rating'
							: `Rated ${payload.rating}/5`
						: null
			};
		case 'tracking.favorite_toggled':
			return {
				action: 'updated',
				detail: 'favorite' in payload ? (payload.favorite ? 'Favorited' : 'Unfavorited') : null
			};
		default:
			return { action: 'updated', detail: null };
	}
}

/**
 * Records a health/status report and optional outbound/conflict activity items for an integration
 * instance. Preserves any pending `syncRequestedAt` so the instance only clears its own request.
 */
export async function reportIntegrationRun(
	db: Db,
	identity: { userId: string; tokenId: string },
	report: IntegrationReportInput
): Promise<{ ok: true; id: string } | { ok: false; reason: 'instance_limit' }> {
	const provider = report.provider.toLowerCase();
	const instanceId = report.instanceId;

	const [existing] = await db
		.select({ id: integrationInstances.id })
		.from(integrationInstances)
		.where(
			and(
				eq(integrationInstances.userId, identity.userId),
				eq(integrationInstances.provider, provider),
				eq(integrationInstances.instanceId, instanceId)
			)
		)
		.limit(1);

	if (!existing) {
		const existingRows = await db
			.select({ id: integrationInstances.id })
			.from(integrationInstances)
			.where(eq(integrationInstances.userId, identity.userId));
		if (existingRows.length >= INTEGRATION_INSTANCES_MAX) {
			return { ok: false, reason: 'instance_limit' };
		}
	}

	const now = new Date();
	const reportedCreatedAt = toDate(report.createdAt);
	const instanceValues = {
		userId: identity.userId,
		apiTokenId: identity.tokenId,
		provider,
		instanceId,
		status: report.status,
		createdAt: reportedCreatedAt ?? now,
		lastProbeAt: toDate(report.lastProbeAt),
		lastRunAt: toDate(report.lastRunAt),
		lastAppliedAt: toDate(report.lastAppliedAt),
		lastCounts: report.lastCounts ?? null,
		lastError: report.lastError && report.lastError.length > 0 ? report.lastError : null,
		conflicts: report.conflicts ?? [],
		updatedAt: now
	};

	const [upserted] = await db
		.insert(integrationInstances)
		.values(instanceValues)
		.onConflictDoUpdate({
			target: [
				integrationInstances.userId,
				integrationInstances.provider,
				integrationInstances.instanceId
			],
			set: {
				apiTokenId: instanceValues.apiTokenId,
				status: instanceValues.status,
				...(reportedCreatedAt ? { createdAt: reportedCreatedAt } : {}),
				lastProbeAt: instanceValues.lastProbeAt,
				lastRunAt: instanceValues.lastRunAt,
				lastAppliedAt: instanceValues.lastAppliedAt,
				lastCounts: instanceValues.lastCounts,
				lastError: instanceValues.lastError,
				...(report.conflicts !== undefined ? { conflicts: report.conflicts } : {}),
				updatedAt: instanceValues.updatedAt
			}
		})
		.returning({ id: integrationInstances.id });

	const activityItems = report.activity ?? [];
	if (activityItems.length > 0) {
		const unresolvedImdbIds = [
			...new Set(
				activityItems
					.filter((item) => !item.mediaId && item.externalId)
					.map((item) => item.externalId as string)
			)
		];

		const mediaIdByImdb = new Map<string, string>();
		for (const chunk of chunkIds(unresolvedImdbIds)) {
			const matches = await db
				.select({
					externalId: mediaExternalIds.externalId,
					mediaId: mediaExternalIds.mediaId
				})
				.from(mediaExternalIds)
				.where(
					and(eq(mediaExternalIds.provider, 'imdb'), inArray(mediaExternalIds.externalId, chunk))
				);
			for (const match of matches) mediaIdByImdb.set(match.externalId, match.mediaId);
		}

		const rows = activityItems.map((item) => {
			const externalId = item.externalId ?? null;
			const resolvedMediaId =
				item.mediaId ?? (externalId ? (mediaIdByImdb.get(externalId) ?? null) : null);
			return {
				id: crypto.randomUUID(),
				userId: identity.userId,
				apiTokenId: identity.tokenId,
				provider,
				instanceId,
				direction: item.direction,
				action: item.action,
				mediaId: resolvedMediaId,
				externalId,
				title: item.title ?? null,
				detail: item.detail ?? null,
				occurredAt: toDate(item.occurredAt) ?? now
			};
		});

		for (const chunk of chunkRows(rows)) {
			await db.insert(integrationActivity).values(chunk);
		}

		const allActivityIds = await db
			.select({ id: integrationActivity.id })
			.from(integrationActivity)
			.where(eq(integrationActivity.userId, identity.userId))
			.orderBy(desc(integrationActivity.occurredAt), desc(integrationActivity.id));
		const overflow = allActivityIds.slice(INTEGRATION_ACTIVITY_MAX);

		for (const chunk of chunkIds(overflow.map((row) => row.id))) {
			await db.delete(integrationActivity).where(inArray(integrationActivity.id, chunk));
		}
	}

	return { ok: true, id: upserted.id };
}

/** Returns the pending manual-sync timestamp (Unix ms) for an integration instance, if any. */
export async function getIntegrationSyncRequest(
	db: Db,
	userId: string,
	provider: string,
	instanceId: string
): Promise<number | null> {
	const [row] = await db
		.select({ syncRequestedAt: integrationInstances.syncRequestedAt })
		.from(integrationInstances)
		.where(
			and(
				eq(integrationInstances.userId, userId),
				eq(integrationInstances.provider, provider.toLowerCase()),
				eq(integrationInstances.instanceId, instanceId)
			)
		)
		.limit(1);
	return row?.syncRequestedAt?.getTime() ?? null;
}

/** Records a manual "Sync now" request timestamp for one of the user's integration instances. */
export async function requestIntegrationSync(
	db: Db,
	userId: string,
	id: string
): Promise<number | null> {
	const now = new Date();
	const [row] = await db
		.update(integrationInstances)
		.set({ syncRequestedAt: now })
		.where(and(eq(integrationInstances.userId, userId), eq(integrationInstances.id, id)))
		.returning({ syncRequestedAt: integrationInstances.syncRequestedAt });
	return row?.syncRequestedAt?.getTime() ?? null;
}

/** Deletes a reported integration instance card belonging to the user. */
export async function dismissIntegrationInstance(
	db: Db,
	userId: string,
	id: string
): Promise<boolean> {
	const deleted = await db
		.delete(integrationInstances)
		.where(and(eq(integrationInstances.userId, userId), eq(integrationInstances.id, id)))
		.returning({ id: integrationInstances.id });
	return deleted.length > 0;
}

/**
 * Returns connected integration instances, providers with multiple active instances, and a unified
 * chronological activity feed combining outbound/conflict reports with authoritative inbound API events.
 */
export async function listIntegrationsOverview(
	db: Db,
	userId: string,
	filters: IntegrationsOverviewFilters = {}
): Promise<IntegrationsOverview> {
	const pageSize = Math.min(
		Math.max(filters.limit ?? DEFAULT_ACTIVITY_LIMIT, 1),
		MAX_ACTIVITY_LIMIT
	);
	const fetchLimit = INTEGRATION_ACTIVITY_MAX;

	const instanceRows = await db
		.select({
			id: integrationInstances.id,
			provider: integrationInstances.provider,
			instanceId: integrationInstances.instanceId,
			apiTokenId: integrationInstances.apiTokenId,
			tokenLabel: apiTokens.label,
			tokenRevokedAt: apiTokens.revokedAt,
			status: integrationInstances.status,
			lastProbeAt: integrationInstances.lastProbeAt,
			lastRunAt: integrationInstances.lastRunAt,
			lastAppliedAt: integrationInstances.lastAppliedAt,
			lastCounts: integrationInstances.lastCounts,
			lastError: integrationInstances.lastError,
			conflicts: integrationInstances.conflicts,
			syncRequestedAt: integrationInstances.syncRequestedAt,
			createdAt: integrationInstances.createdAt,
			updatedAt: integrationInstances.updatedAt
		})
		.from(integrationInstances)
		.leftJoin(apiTokens, eq(integrationInstances.apiTokenId, apiTokens.id))
		.where(eq(integrationInstances.userId, userId))
		.orderBy(desc(integrationInstances.updatedAt));

	const instances: IntegrationInstanceSummary[] = instanceRows.map((row) => ({
		id: row.id,
		provider: row.provider,
		instanceId: row.instanceId,
		apiTokenId: row.apiTokenId,
		tokenLabel: row.tokenLabel ?? null,
		tokenRevokedAt: row.tokenRevokedAt?.getTime() ?? null,
		status: row.status,
		lastProbeAt: row.lastProbeAt?.getTime() ?? null,
		lastRunAt: row.lastRunAt?.getTime() ?? null,
		lastAppliedAt: row.lastAppliedAt?.getTime() ?? null,
		lastCounts: row.lastCounts ?? null,
		lastError: row.lastError ?? null,
		conflicts: Array.isArray(row.conflicts) ? row.conflicts : [],
		syncRequestedAt: row.syncRequestedAt?.getTime() ?? null,
		createdAt: row.createdAt?.getTime() ?? null,
		updatedAt: row.updatedAt.getTime()
	}));

	const duplicateCutoff = Date.now() - DUPLICATE_WINDOW_MS;
	const activeCountByProvider = new Map<string, number>();
	for (const instance of instances) {
		if (instance.tokenRevokedAt === null && instance.updatedAt >= duplicateCutoff) {
			activeCountByProvider.set(
				instance.provider,
				(activeCountByProvider.get(instance.provider) ?? 0) + 1
			);
		}
	}
	const duplicateProviders = [...activeCountByProvider.entries()]
		.filter(([, count]) => count > 1)
		.map(([provider]) => provider)
		.sort();

	// Lookup maps for attributing inbound `origin = 'api'` events back to tokens and instances.
	const tokenRows = await db
		.select({ id: apiTokens.id, label: apiTokens.label })
		.from(apiTokens)
		.where(eq(apiTokens.userId, userId));
	const tokenLabelById = new Map(tokenRows.map((row) => [row.id, row.label]));
	const instanceByTokenId = new Map<string, { provider: string; instanceId: string }>();
	for (const instance of instances) {
		if (instance.apiTokenId && !instanceByTokenId.has(instance.apiTokenId)) {
			instanceByTokenId.set(instance.apiTokenId, {
				provider: instance.provider,
				instanceId: instance.instanceId
			});
		}
	}

	const normalizedProviderFilter = filters.provider?.trim().toLowerCase() || undefined;
	const rawItems: Array<Omit<IntegrationActivitySummary, 'mediaType' | 'tmdbId'>> = [];

	const activityWhere = [eq(integrationActivity.userId, userId)];
	if (filters.direction) activityWhere.push(eq(integrationActivity.direction, filters.direction));
	if (filters.action) activityWhere.push(eq(integrationActivity.action, filters.action));
	if (normalizedProviderFilter) {
		activityWhere.push(eq(integrationActivity.provider, normalizedProviderFilter));
	}

	const reportedRows = await db
		.select()
		.from(integrationActivity)
		.where(and(...activityWhere))
		.orderBy(desc(integrationActivity.occurredAt), desc(integrationActivity.id))
		.limit(fetchLimit);

	for (const row of reportedRows) {
		rawItems.push({
			id: `act:${row.id}`,
			direction: row.direction,
			action: row.action,
			provider: row.provider,
			instanceId: row.instanceId,
			tokenLabel: row.apiTokenId ? (tokenLabelById.get(row.apiTokenId) ?? null) : null,
			mediaId: row.mediaId,
			externalId: row.externalId,
			title: row.title,
			detail: row.detail,
			occurredAt: row.occurredAt.getTime()
		});
	}

	const includeInboundEvents = filters.direction !== 'out' && filters.action !== 'conflict';

	if (includeInboundEvents) {
		const apiEvents = await db
			.select({
				id: events.id,
				type: events.type,
				entityId: events.entityId,
				payload: events.payload,
				apiTokenId: events.apiTokenId,
				serverReceivedAt: events.serverReceivedAt
			})
			.from(events)
			.where(and(eq(events.userId, userId), eq(events.origin, 'api')))
			.orderBy(desc(events.sequence))
			.limit(fetchLimit);

		for (const event of apiEvents) {
			const mapped = mapApiEvent(event.type, event.payload);
			if (filters.action && mapped.action !== filters.action) continue;

			const matchedInstance = event.apiTokenId
				? instanceByTokenId.get(event.apiTokenId)
				: undefined;
			const provider = matchedInstance?.provider ?? 'api';
			if (normalizedProviderFilter && provider !== normalizedProviderFilter) continue;

			rawItems.push({
				id: `evt:${event.id}`,
				direction: 'in',
				action: mapped.action,
				provider,
				instanceId: matchedInstance?.instanceId ?? null,
				tokenLabel: event.apiTokenId ? (tokenLabelById.get(event.apiTokenId) ?? null) : null,
				mediaId: event.entityId,
				externalId: null,
				title: null,
				detail: mapped.detail,
				occurredAt: event.serverReceivedAt.getTime()
			});
		}
	}

	rawItems.sort((a, b) => b.occurredAt - a.occurredAt || b.id.localeCompare(a.id));

	const total = rawItems.length;
	const totalPages = Math.max(1, Math.ceil(total / pageSize));
	const page = Math.min(Math.max(filters.page ?? 1, 1), totalPages);
	const pageItems = rawItems.slice((page - 1) * pageSize, page * pageSize);

	const mediaIds = [
		...new Set(pageItems.map((item) => item.mediaId).filter((id): id is string => id !== null))
	];
	const mediaById = new Map<
		string,
		{ title: string; type: 'movie' | 'show'; provider: string; externalId: string | null }
	>();
	for (const chunk of chunkIds(mediaIds)) {
		const rows = await db
			.select({
				id: media.id,
				title: media.title,
				type: media.type,
				provider: media.provider,
				externalId: media.externalId
			})
			.from(media)
			.where(inArray(media.id, chunk));
		for (const row of rows) mediaById.set(row.id, row);
	}

	const activity: IntegrationActivitySummary[] = pageItems.map((item) => {
		const ref = item.mediaId ? mediaById.get(item.mediaId) : undefined;
		return {
			...item,
			title: ref?.title ?? item.title ?? null,
			mediaType: ref?.type ?? null,
			tmdbId: ref ? parseTmdbNumericId(ref.provider, ref.externalId) : null
		};
	});

	return {
		instances,
		duplicateProviders,
		activity,
		pagination: { page, pageSize, total, totalPages }
	};
}
