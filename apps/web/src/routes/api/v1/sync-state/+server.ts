import { json } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { env } from '#lib/server/bindings.js';
import { authenticateApiToken } from '#lib/server/api/auth.js';
import { syncState } from '#lib/server/db/schema.js';
import { getIntegrationSyncRequest } from '#lib/server/integrations/index.js';
import { problem, tooManyRequests } from '#lib/server/http/problem.js';
import { actorRateLimitKey, withinRateLimit } from '#lib/server/http/rate-limit.js';
import type { RequestHandler } from './$types';

/**
 * The caller's event watermark — the change marker a connected client polls instead of re-reading
 * the library on a schedule. `sync_state.last_sequence` is the reservation high-water mark the
 * projection already keeps, so it only moves when an event is applied, and it is one primary-key
 * read with no payload.
 *
 * When both `provider` and `instanceId` query params are supplied, the response also includes
 * `syncRequestedAt` so the instance can honor a manual "Sync now" request.
 */
export const GET: RequestHandler = async ({ request, url, locals }) => {
	if (!locals.db) return problem(503, 'Service unavailable');

	const identity = await authenticateApiToken(request, locals.db);
	if (!identity)
		return problem(401, 'Unauthorized', {
			detail: 'A valid bearer token is required.',
			headers: { 'www-authenticate': 'Bearer' }
		});
	if (!(await withinRateLimit(env, 'APP_RATE_LIMITER', actorRateLimitKey(identity.userId)))) {
		return tooManyRequests(60, 'Too many API requests. Try again shortly.');
	}

	const [row] = await locals.db
		.select({ sequence: syncState.lastSequence })
		.from(syncState)
		.where(eq(syncState.userId, identity.userId))
		.limit(1);

	const sequence = row?.sequence ?? 0;
	const provider = url.searchParams.get('provider')?.trim();
	const instanceId = url.searchParams.get('instanceId')?.trim();
	if (provider && instanceId) {
		const syncRequestedAt = await getIntegrationSyncRequest(
			locals.db,
			identity.userId,
			provider,
			instanceId
		);
		return json({ sequence, syncRequestedAt }, { headers: { 'cache-control': 'no-store' } });
	}

	// A user with no events has no row: their watermark is the start of their log.
	return json({ sequence }, { headers: { 'cache-control': 'no-store' } });
};
