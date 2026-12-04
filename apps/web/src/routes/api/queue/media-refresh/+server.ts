import { env } from '#lib/server/bindings.js';
import { error, json } from '@sveltejs/kit';
import { z } from 'zod';
import { problem, zodProblem } from '#lib/server/http/problem.js';
import { createTmdbClient } from '#lib/server/tmdb/index.js';
import { processMediaRefreshBatch } from '#lib/server/media/refresh-consumer.js';
import type { QueueOutcome } from '#lib/server/queue/types.js';
import { isAuthorizedCronRequest } from '#lib/server/http/secret.js';
import { MEDIA_PROVIDERS } from '#lib/sync/events.js';
import type { RequestHandler } from './$types';

const bodySchema = z.object({
	messages: z
		.array(
			z.object({
				body: z.object({
					provider: z.enum(MEDIA_PROVIDERS),
					externalId: z.string().min(1),
					force: z.boolean().optional()
				}),
				attempts: z.number().int().min(1)
			})
		)
		.max(100)
});

/** Returns QueueOutcome[] rather than acking: only the self-fetching caller holds the real `Message` objects. */
export const POST: RequestHandler = async ({ request, locals }) => {
	if (!(await isAuthorizedCronRequest(request, env.CRON_SECRET))) {
		error(401, 'Unauthorized');
	}
	if (!locals.db) error(503, 'Service unavailable');
	if (!env.TMDB_API_KEY) error(503, 'Service unavailable');

	const raw: unknown = await request.json().catch(() => undefined);
	if (raw === undefined) {
		return problem(400, 'Malformed request body', { detail: 'Body must be valid JSON.' });
	}
	const parsed = bodySchema.safeParse(raw);
	if (!parsed.success) return zodProblem(parsed.error);

	const outcomes: QueueOutcome[] = await processMediaRefreshBatch(
		locals.db,
		createTmdbClient(env.TMDB_API_KEY),
		parsed.data.messages,
		Date.now()
	);

	return json({ outcomes });
};
