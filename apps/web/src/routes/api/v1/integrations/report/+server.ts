import { json } from '@sveltejs/kit';
import { env } from '#lib/server/bindings.js';
import { authenticateApiToken } from '#lib/server/api/auth.js';
import {
	INTEGRATION_INSTANCES_MAX,
	integrationReportSchema,
	reportIntegrationRun
} from '#lib/server/integrations/index.js';
import { problem, tooManyRequests, zodProblem } from '#lib/server/http/problem.js';
import { actorRateLimitKey, withinRateLimit } from '#lib/server/http/rate-limit.js';
import type { RequestHandler } from './$types';

const NO_STORE = { 'cache-control': 'no-store' } as const;

/**
 * Accepts a status report and optional outbound/conflict activity items from an authenticated
 * external integration instance.
 */
export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.db) return problem(503, 'Service unavailable');

	const identity = await authenticateApiToken(request, locals.db);
	if (!identity) {
		return problem(401, 'Unauthorized', {
			detail: 'A valid bearer token is required.',
			headers: { 'www-authenticate': 'Bearer' }
		});
	}

	if (!(await withinRateLimit(env, 'APP_RATE_LIMITER', actorRateLimitKey(identity.userId)))) {
		return tooManyRequests(60, 'Too many API requests. Try again shortly.');
	}

	const raw: unknown = await request.json().catch(() => undefined);
	if (raw === undefined) {
		return problem(400, 'Malformed request body', { detail: 'Body must be valid JSON.' });
	}

	const parsed = integrationReportSchema.safeParse(raw);
	if (!parsed.success) return zodProblem(parsed.error);

	const result = await reportIntegrationRun(locals.db, identity, parsed.data);
	if (!result.ok) {
		return problem(409, 'Integration instance limit reached', {
			detail: `Dismiss an unused integration first (at most ${INTEGRATION_INSTANCES_MAX} instances allowed).`
		});
	}

	return json({ ok: true, id: result.id }, { headers: NO_STORE });
};
