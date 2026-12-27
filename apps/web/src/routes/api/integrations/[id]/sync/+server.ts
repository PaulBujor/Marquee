import { error, json } from '@sveltejs/kit';
import { requestIntegrationSync } from '#lib/server/integrations/index.js';
import { problem } from '#lib/server/http/problem.js';
import type { RequestHandler } from './$types';

const NO_STORE = { 'cache-control': 'no-store' } as const;

export const POST: RequestHandler = async ({ locals, params }) => {
	if (!locals.user) error(401, 'Unauthorized');
	if (!locals.db) error(503, 'Service unavailable');

	const syncRequestedAt = await requestIntegrationSync(locals.db, locals.user.id, params.id);
	if (syncRequestedAt === null) return problem(404, 'Integration not found');

	return json({ syncRequestedAt }, { headers: NO_STORE });
};
