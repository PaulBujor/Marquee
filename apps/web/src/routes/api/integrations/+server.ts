import { error, json } from '@sveltejs/kit';
import {
	INTEGRATION_ACTIONS,
	INTEGRATION_DIRECTIONS,
	type IntegrationAction,
	type IntegrationDirection
} from '#lib/server/db/schema.js';
import { listIntegrationsOverview } from '#lib/server/integrations/index.js';
import type { RequestHandler } from './$types';

const NO_STORE = { 'cache-control': 'no-store' } as const;

export const GET: RequestHandler = async ({ locals, url }) => {
	if (!locals.user) error(401, 'Unauthorized');
	if (!locals.db) error(503, 'Service unavailable');

	const rawDirection = url.searchParams.get('direction');
	const direction = INTEGRATION_DIRECTIONS.includes(rawDirection as IntegrationDirection)
		? (rawDirection as IntegrationDirection)
		: undefined;

	const rawAction = url.searchParams.get('action');
	const action = INTEGRATION_ACTIONS.includes(rawAction as IntegrationAction)
		? (rawAction as IntegrationAction)
		: undefined;

	const provider = url.searchParams.get('provider')?.trim() || undefined;

	const rawPage = url.searchParams.get('page');
	const parsedPage = rawPage ? Number.parseInt(rawPage, 10) : NaN;
	const page = Number.isFinite(parsedPage) ? parsedPage : undefined;

	const rawLimit = url.searchParams.get('limit');
	const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : NaN;
	const limit = Number.isFinite(parsedLimit) ? parsedLimit : undefined;

	const overview = await listIntegrationsOverview(locals.db, locals.user.id, {
		direction,
		action,
		provider,
		page,
		limit
	});
	return json(overview, { headers: NO_STORE });
};
