import { env } from '#lib/server/bindings.js';
import { error, json } from '@sveltejs/kit';
import { createTmdbClient } from '#lib/server/tmdb/index.js';
import { resolveMediaSync } from '#lib/server/media/sync.js';
import { mediaSyncRequestSchema } from '#lib/sync/media-protocol.js';
import { problem, tooManyRequests, zodProblem } from '#lib/server/http/problem.js';
import { syncEventBudget } from '#lib/server/http/rate-limit.js';
import type { RequestHandler } from './$types';

/** Client sends identity only; the server derives the id and hydrates from TMDB, so `linked` rows can't be poisoned with client metadata. */
export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) error(401, 'Unauthorized');
	if (!locals.db) error(503, 'Service unavailable');
	const apiKey = env.TMDB_API_KEY;
	if (!apiKey) error(503, 'Media is not configured.');

	const raw: unknown = await request.json().catch(() => undefined);
	if (raw === undefined)
		return problem(400, 'Malformed request body', { detail: 'Body must be valid JSON.' });
	const parsed = mediaSyncRequestSchema.safeParse(raw);
	if (!parsed.success) return zodProblem(parsed.error);

	// Hydration is the expensive half of a sync, so refs are charged to the same per-user event
	// budget the events channel uses (`have` is a version diff — a D1 read only, not charged).
	const budget = syncEventBudget(locals.user.id, parsed.data.refs.length);
	if (budget.limited)
		return tooManyRequests(
			budget.retryAfterSec,
			'Too many titles requested. Retry the same batch after the delay.'
		);

	const tmdb = createTmdbClient(apiKey);
	const response = await resolveMediaSync(locals.db, tmdb, locals.user.id, parsed.data);
	return json(response);
};
