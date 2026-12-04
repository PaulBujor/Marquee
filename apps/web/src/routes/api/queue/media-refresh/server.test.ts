import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { isHttpError } from '@sveltejs/kit';
import { createTestDb } from '#lib/server/db/test-db.js';
import { media } from '#lib/server/db/schema.js';
import { seedMediaId } from '#lib/sync/events.js';
import { POST } from './+server';
import { setTestBindings } from '#lib/server/test/cloudflare-workers.js';

type Handler = typeof POST;
type RequestEvent = Parameters<Handler>[0];

const SECRET = 'cron-secret';

function makeEvent(opts: {
	db?: ReturnType<typeof createTestDb>;
	header?: string | null;
	apiKey?: string | null;
	body?: unknown;
}): RequestEvent {
	const { db, header = SECRET, apiKey = 'tmdb-key', body = { messages: [] } } = opts;
	const request = {
		headers: { get: (name: string) => (name === 'x-cron-key' ? header : null) },
		json: async () => body
	};
	setTestBindings({ CRON_SECRET: SECRET, ...(apiKey === null ? {} : { TMDB_API_KEY: apiKey }) });
	return { request, locals: { db } } as unknown as RequestEvent;
}

async function thrownBy(run: () => unknown): Promise<{ status: number }> {
	try {
		await run();
		throw new Error('expected the handler to throw');
	} catch (err) {
		return err as { status: number };
	}
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('POST /api/queue/media-refresh', () => {
	it('401s without a valid x-cron-key', async () => {
		const err = await thrownBy(() => POST(makeEvent({ header: 'wrong' })));
		expect(isHttpError(err)).toBe(true);
		expect(err.status).toBe(401);
	});

	it('503s without a db', async () => {
		const err = await thrownBy(() => POST(makeEvent({ db: undefined })));
		expect(err.status).toBe(503);
	});

	it('503s without TMDB_API_KEY configured', async () => {
		const err = await thrownBy(() => POST(makeEvent({ db: createTestDb(), apiKey: null })));
		expect(err.status).toBe(503);
	});

	it('processes each message and returns one outcome per message, in order', async () => {
		const db = createTestDb();
		await db.insert(media).values({
			id: seedMediaId('tmdb', 'show/1'),
			provider: 'tmdb',
			externalId: 'show/1',
			source: 'linked',
			type: 'show',
			title: 'show/1',
			inProduction: true,
			version: 1,
			refreshedAt: 0
		});
		const fetchSpy = vi.fn(async (input: URL | string) => {
			const path = new URL(String(input)).pathname;
			if (/\/season\/\d+$/.test(path)) {
				return new Response(JSON.stringify({ season_number: 1, name: 'S1', episodes: [] }));
			}
			return new Response(
				JSON.stringify({
					id: 1,
					name: 'title',
					first_air_date: '2026-01-01',
					status: 'Returning Series',
					in_production: true,
					seasons: [{ season_number: 1, name: 'S1', episode_count: 1 }]
				})
			);
		});
		vi.stubGlobal('fetch', fetchSpy);

		const res = await POST(
			makeEvent({
				db,
				body: { messages: [{ body: { provider: 'tmdb', externalId: 'show/1' }, attempts: 1 }] }
			})
		);
		const result = (await res.json()) as { outcomes: string[] };

		expect(result.outcomes).toEqual(['ack']);
	});

	it('acks a 404 and records the title as unavailable', async () => {
		const db = createTestDb();
		const id = seedMediaId('tmdb', 'movie/2');
		await db.insert(media).values({
			id,
			provider: 'tmdb',
			externalId: 'movie/2',
			source: 'linked',
			type: 'movie',
			title: 'movie/2',
			releaseDate: null,
			version: 1,
			refreshedAt: 0
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('Not Found', { status: 404 }))
		);

		const res = await POST(
			makeEvent({
				db,
				body: { messages: [{ body: { provider: 'tmdb', externalId: 'movie/2' }, attempts: 1 }] }
			})
		);

		expect(((await res.json()) as { outcomes: string[] }).outcomes).toEqual(['ack']);
		const [row] = await db.select().from(media).where(eq(media.id, id));
		expect(row.unavailableAt).not.toBeNull();
	});

	it('400s on malformed JSON or an invalid message body', async () => {
		const db = createTestDb();
		const invalidShape = await POST(
			makeEvent({ db, body: { messages: [{ body: {}, attempts: 0 }] } })
		);
		expect(invalidShape.status).toBe(400);

		const badJsonRequest = {
			headers: { get: (name: string) => (name === 'x-cron-key' ? SECRET : null) },
			json: async () => {
				throw new SyntaxError('Unexpected token');
			}
		};
		setTestBindings({ CRON_SECRET: SECRET, TMDB_API_KEY: 'tmdb-key' });
		const badJson = await POST({
			request: badJsonRequest,
			locals: { db }
		} as unknown as RequestEvent);
		expect(badJson.status).toBe(400);
	});
});
