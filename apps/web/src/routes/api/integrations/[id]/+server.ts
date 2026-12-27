import { error, json } from '@sveltejs/kit';
import { dismissIntegrationInstance } from '#lib/server/integrations/index.js';
import { problem } from '#lib/server/http/problem.js';
import type { RequestHandler } from './$types';

const NO_STORE = { 'cache-control': 'no-store' } as const;

export const DELETE: RequestHandler = async ({ locals, params }) => {
	if (!locals.user) error(401, 'Unauthorized');
	if (!locals.db) error(503, 'Service unavailable');

	const removed = await dismissIntegrationInstance(locals.db, locals.user.id, params.id);
	if (!removed) return problem(404, 'Integration not found');

	return json({ ok: true }, { headers: NO_STORE });
};
