import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	applyCommands,
	COMMAND_BATCH_MAX,
	listLibrary,
	MarqueeError,
	PAGES_MAX,
	readSyncProbe,
	readSyncState,
	reportIntegration,
	type LibraryEntry,
	type MarqueeClient
} from './marquee';

const LIBRARY = 'https://marquee.internal/api/v1/library';
const TOKEN = 'mqr_test_token';

/**
 * A binding that answers only the URLs a test registers — or, for a read that never ends, whatever
 * `fallback` says — and throws on anything else, so a request the client makes of its own accord
 * cannot go unnoticed.
 */
function stubBinding(routes: Record<string, () => Response>, fallback?: (url: URL) => Response) {
	const calls: { url: string; init?: RequestInit }[] = [];

	const fetcher = {
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			calls.push({ url, init });

			const route = routes[url];
			if (route) return route();
			if (fallback) return fallback(new URL(url));
			throw new Error(`unexpected request: ${url}`);
		}
	} as unknown as Fetcher;

	return { fetcher, calls };
}

const client = (fetcher: Fetcher): MarqueeClient => ({ fetcher, token: TOKEN });

afterEach(() => vi.unstubAllGlobals());

const entry = (mediaId: string): LibraryEntry => ({
	imdbId: 'tt0944947',
	tracking: { mediaId, status: 'watching', removed: false },
	media: { id: mediaId, type: 'show' },
	episodes: [{ season: 1, episode: 1, watched: true }]
});

const page = (entries: LibraryEntry[], nextCursor: string | null) =>
	Response.json({ entries, nextCursor });

const SYNC_STATE = 'https://marquee.internal/api/v1/sync-state';

describe('readSyncState', () => {
	it('reads the watermark through the binding, with the bearer token', async () => {
		const { fetcher, calls } = stubBinding({ [SYNC_STATE]: () => Response.json({ sequence: 12 }) });

		expect(await readSyncState(client(fetcher))).toBe(12);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.init?.method).toBe('GET');
		expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
	});

	// A success without one would otherwise compare as "unchanged" against a missing watermark, which
	// is the one answer that silently stops the bridge reconciling.
	it.each([[{}], [{ sequence: '12' }], [null]])('refuses %o as a watermark', async (body) => {
		const { fetcher } = stubBinding({ [SYNC_STATE]: () => Response.json(body) });

		await expect(readSyncState(client(fetcher))).rejects.toThrow(MarqueeError);
	});

	it('carries the status of a refusal', async () => {
		const { fetcher } = stubBinding({ [SYNC_STATE]: () => new Response('nope', { status: 401 }) });

		await expect(readSyncState(client(fetcher))).rejects.toMatchObject({ status: 401 });
	});
});

describe('readSyncProbe', () => {
	it('passes provider and instanceId query params and parses syncRequestedAt', async () => {
		const url = `${SYNC_STATE}?provider=stremio&instanceId=sbr_01234567`;
		const { fetcher, calls } = stubBinding({
			[url]: () => Response.json({ sequence: 5, syncRequestedAt: 1700000000000 })
		});

		await expect(
			readSyncProbe(client(fetcher), { provider: 'stremio', instanceId: 'sbr_01234567' })
		).resolves.toEqual({ sequence: 5, syncRequestedAt: 1700000000000 });
		expect(calls).toHaveLength(1);
	});

	it('normalizes missing syncRequestedAt to null', async () => {
		const { fetcher } = stubBinding({ [SYNC_STATE]: () => Response.json({ sequence: 3 }) });

		await expect(readSyncProbe(client(fetcher))).resolves.toEqual({
			sequence: 3,
			syncRequestedAt: null
		});
	});
});

describe('reportIntegration', () => {
	it('posts the report payload with bearer auth', async () => {
		const reportUrl = 'https://marquee.internal/api/v1/integrations/report';
		const { fetcher, calls } = stubBinding({
			[reportUrl]: () => Response.json({ ok: true, id: 'inst-1' })
		});
		const payload = {
			provider: 'stremio',
			instanceId: 'sbr_01234567',
			status: 'ok' as const,
			lastCounts: { applied: 1, created: 0, conflicted: 0, skipped: 0 }
		};

		await reportIntegration(client(fetcher), payload);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.init?.method).toBe('POST');
		expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
		expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(payload);
	});
});

describe('listLibrary', () => {
	it('walks the cursor to the end', async () => {
		const { fetcher, calls } = stubBinding({
			[`${LIBRARY}`]: () => page([entry('a')], 'next'),
			[`${LIBRARY}?cursor=next`]: () => page([entry('b')], null)
		});

		const entries = await listLibrary(client(fetcher));

		expect(entries.map((e) => e.tracking.mediaId)).toEqual(['a', 'b']);
		expect(calls.map((c) => c.url)).toEqual([`${LIBRARY}`, `${LIBRARY}?cursor=next`]);
	});

	it('reads with the bearer token and never follows a redirect', async () => {
		const { fetcher, calls } = stubBinding({ [`${LIBRARY}`]: () => page([], null) });

		await listLibrary(client(fetcher));

		const init = calls[0]?.init;
		expect(init?.method).toBe('GET');
		expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
		// A redirect would carry the bearer wherever it points.
		expect(init?.redirect).toBe('manual');
	});

	// A receiver whose cursor echoes or never ends must not be paged until the Worker is killed.
	it('stops on a cursor that does not advance', async () => {
		const { fetcher, calls } = stubBinding({}, () => page([], 'same'));

		const error = await listLibrary(client(fetcher)).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(MarqueeError);
		expect((error as MarqueeError).message).toMatch(/repeated a cursor/);
		expect(calls).toHaveLength(2);
	});

	it('stops paging a cursor that never ends', async () => {
		const { fetcher, calls } = stubBinding({}, (url) =>
			page([], String(Number(url.searchParams.get('cursor') ?? 0) + 1))
		);

		const error = await listLibrary(client(fetcher)).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(MarqueeError);
		expect((error as MarqueeError).message).toMatch(/longer than/);
		// The page ceiling is a term in the pass's subrequest budget, not a free limit.
		expect(calls).toHaveLength(20);
	});

	// A 200 whose body is not a page must not read as a library — nor as a string's characters.
	it('refuses a success that is not a page of entries', async () => {
		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () => Response.json({ entries: 'oops', nextCursor: null })
		});

		const error = await listLibrary(client(fetcher)).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(MarqueeError);
		expect((error as MarqueeError).status).toBe(200);
	});

	it('reports a call that never got an answer as status 0', async () => {
		for (const failure of [
			new TypeError('fetch failed'),
			Object.assign(new Error('timed out'), { name: 'TimeoutError' })
		]) {
			const { fetcher } = stubBinding({}, () => {
				throw failure;
			});

			const error = await listLibrary(client(fetcher)).catch((err: unknown) => err);

			expect(error).toBeInstanceOf(MarqueeError);
			expect((error as MarqueeError).status).toBe(0);
			expect((error as MarqueeError).message).toContain(failure.name);
		}
	});

	// A 400 from one bad item has to say which field it refused, or it is undiagnosable.
	it('carries the problem detail of a refusal, capped', async () => {
		const detail = `items[3].episodes: ${'x'.repeat(500)}`;

		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () => Response.json({ title: 'Bad request', detail }, { status: 400 })
		});

		const error = await listLibrary(client(fetcher)).catch((err: unknown) => err);

		expect((error as MarqueeError).status).toBe(400);
		expect((error as MarqueeError).message).toBe(`Marquee answered 400: ${detail.slice(0, 200)}`);
	});

	// A refusal with no detail is usually not Marquee's: a block page is HTML, and its first words
	// are the only diagnosis there is.
	it('quotes the body when the refusal carries no detail', async () => {
		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () => new Response('gateway\n  timeout', { status: 502 })
		});

		const error = await listLibrary(client(fetcher)).catch((err: unknown) => err);

		expect((error as MarqueeError).message).toBe('Marquee answered 502: gateway timeout');
	});

	it('caps the body it quotes', async () => {
		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () => new Response('x'.repeat(400), { status: 502 })
		});

		const error = await listLibrary(client(fetcher)).catch((err: unknown) => err);

		// `Marquee answered 502: ` is 22 characters, and the excerpt stops at 120.
		expect((error as MarqueeError).message).toHaveLength(22 + 120);
	});

	// The failure that started this: a 403 from in front of the Worker reads exactly like a dead
	// token, so the answer has to name who gave it.
	it('carries the edge trace and the answering server of a refusal', async () => {
		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () =>
				new Response('<html>Attention Required! | Cloudflare</html>', {
					status: 403,
					headers: { 'cf-ray': '9ae3b0f2dae1e3a1-CDG', server: 'cloudflare' }
				})
		});

		const error = (await listLibrary(client(fetcher)).catch((err: unknown) => err)) as MarqueeError;

		expect(error.ray).toBe('9ae3b0f2dae1e3a1-CDG');
		expect(error.server).toBe('cloudflare');
		expect(error.message).toContain('cf-ray 9ae3b0f2dae1e3a1-CDG');
		expect(error.message).toContain('Attention Required');
	});

	it('says nothing about a trace an answer did not carry', async () => {
		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () => new Response('nope', { status: 500 })
		});

		const error = (await listLibrary(client(fetcher)).catch((err: unknown) => err)) as MarqueeError;

		expect(error.ray).toBeNull();
		expect(error.server).toBeNull();
		expect(error.message).toBe('Marquee answered 500: nope');
	});

	// The binding is the whole point: a request that reached the public network would land in front
	// of the Worker again, which is the failure this replaced.
	it('goes through the binding and never the public network', async () => {
		const publicFetch = vi.fn(() => {
			throw new Error('public fetch used');
		});
		vi.stubGlobal('fetch', publicFetch);

		const { fetcher, calls } = stubBinding({ [`${LIBRARY}`]: () => page([], null) });
		await listLibrary(client(fetcher));

		expect(publicFetch).not.toHaveBeenCalled();
		expect(calls.map(({ url }) => url)).toEqual([LIBRARY]);
	});

	it('concatenates three pages in the order the cursors name', async () => {
		const { fetcher, calls } = stubBinding({
			[LIBRARY]: () => page([entry('a'), entry('b')], 'p2'),
			[`${LIBRARY}?cursor=p2`]: () => page([entry('c'), entry('d')], 'p3'),
			[`${LIBRARY}?cursor=p3`]: () => page([entry('e')], null)
		});

		const entries = await listLibrary(client(fetcher));

		expect(entries.map((e) => e.tracking.mediaId)).toEqual(['a', 'b', 'c', 'd', 'e']);
		expect(calls.map((c) => c.url)).toEqual([
			LIBRARY,
			`${LIBRARY}?cursor=p2`,
			`${LIBRARY}?cursor=p3`
		]);
	});

	// A cursor is the receiver's to mint, so the client forwards the exact string it was handed rather
	// than assuming it is a number — including characters a query string would give meaning to.
	it('forwards an opaque cursor unchanged', async () => {
		const cursor = 'tt0944947+2024-01-01T00:00:00Z/==';
		const query = new URLSearchParams({ cursor }).toString();
		const { fetcher, calls } = stubBinding({
			[LIBRARY]: () => page([entry('a')], cursor),
			[`${LIBRARY}?${query}`]: () => page([entry('b')], null)
		});

		expect(await listLibrary(client(fetcher))).toHaveLength(2);
		expect(new URL(calls[1]?.url ?? '').searchParams.get('cursor')).toBe(cursor);
	});

	// The ceiling is where a real library meets it: at the endpoint's 100-entry default page, a full
	// `PAGES_MAX` walk is 2,000 titles — the largest library one pass can read, for 20 subrequests.
	it('reads a 2,000-title library in exactly the page ceiling', async () => {
		const routes: Record<string, () => Response> = {};
		for (let p = 0; p < PAGES_MAX; p += 1) {
			const entries = Array.from({ length: 100 }, (_, i) => entry(`p${p}-${i}`));
			routes[p === 0 ? LIBRARY : `${LIBRARY}?cursor=p${p}`] = () =>
				page(entries, p + 1 < PAGES_MAX ? `p${p + 1}` : null);
		}
		const { fetcher, calls } = stubBinding(routes);

		const entries = await listLibrary(client(fetcher));

		expect(entries).toHaveLength(PAGES_MAX * 100);
		expect(entries[0]?.tracking.mediaId).toBe('p0-0');
		expect(entries.at(-1)?.tracking.mediaId).toBe(`p${PAGES_MAX - 1}-99`);
		expect(calls).toHaveLength(PAGES_MAX);
		// The page size is the receiver's default: the client names a cursor and nothing else.
		expect([...new URL(calls[0]?.url ?? '').searchParams.keys()]).toEqual([]);
		for (const { url } of calls.slice(1))
			expect([...new URL(url).searchParams.keys()]).toEqual(['cursor']);
	});

	it.each([401, 403, 429, 500, 503])('throws a typed error for %i', async (status) => {
		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () => new Response('nope', { status })
		});

		const error = await listLibrary(client(fetcher)).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(MarqueeError);
		// The status is the whole point: 401 means pair again, 429 and 5xx mean wait.
		expect((error as MarqueeError).status).toBe(status);
	});

	// A 200 that is not the envelope must not read as an empty library.
	it('refuses a success that is not JSON', async () => {
		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () => new Response('<html>', { status: 200 })
		});

		const error = await listLibrary(client(fetcher)).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(MarqueeError);
		expect((error as MarqueeError).message).toMatch(/JSON/);
	});
});

describe('applyCommands', () => {
	it('posts the batch and returns what the receiver did', async () => {
		const result = { applied: 1, unchanged: 0, failed: [] };
		const { fetcher, calls } = stubBinding({
			[`${LIBRARY}`]: () => Response.json(result)
		});

		const items = [{ type: 'show' as const, id: 'tt0944947', removed: false }];
		await expect(applyCommands(client(fetcher), items)).resolves.toEqual(result);

		const init = calls[0]?.init;
		expect(init?.method).toBe('POST');
		expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
		expect(JSON.parse(String(init?.body))).toEqual({ items });
	});

	it('throws a typed error rather than a half-read batch', async () => {
		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () => Response.json({ title: 'Bad request' }, { status: 400 })
		});

		const error = await applyCommands(client(fetcher), [
			{ type: 'movie', id: 'tt0133093', status: 'completed' }
		]).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(MarqueeError);
		expect((error as MarqueeError).status).toBe(400);
	});

	// A plan with nothing to apply is not a request: the stub throws on any call.
	it('sends nothing for an empty plan', async () => {
		const { fetcher, calls } = stubBinding({});

		await expect(applyCommands(client(fetcher), [])).resolves.toEqual({
			applied: 0,
			unchanged: 0,
			failed: []
		});
		expect(calls).toEqual([]);
	});

	// The receiver refuses an oversized batch outright, and a refusal applies nothing at all.
	it('splits a batch at the client ceiling and merges the results', async () => {
		const { fetcher, calls } = stubBinding({
			[`${LIBRARY}`]: () => Response.json({ applied: 1, unchanged: 0, failed: [] })
		});

		const items = Array.from({ length: COMMAND_BATCH_MAX + 1 }, (_, index) => ({
			type: 'movie' as const,
			id: `tt${1000 + index}`
		}));

		await expect(applyCommands(client(fetcher), items)).resolves.toEqual({
			applied: 2,
			unchanged: 0,
			failed: []
		});

		expect(calls).toHaveLength(2);
		expect(JSON.parse(String(calls[0]?.init?.body)).items).toHaveLength(COMMAND_BATCH_MAX);
		expect(JSON.parse(String(calls[1]?.init?.body)).items).toHaveLength(1);
	});

	// One command naming a whole series is refused too, so it goes as several items in one batch.
	it('splits one item’s episodes at the receiver’s ceiling', async () => {
		const { fetcher, calls } = stubBinding({
			[`${LIBRARY}`]: () => Response.json({ applied: 2, unchanged: 0, failed: [] })
		});

		const episodes = Array.from({ length: 501 }, (_, index) => ({
			season: 1,
			episode: index + 1,
			watched: true
		}));

		await applyCommands(client(fetcher), [
			{ type: 'show', id: 'tt0944947', removed: false, episodes }
		]);

		expect(calls).toHaveLength(1);
		const sent = JSON.parse(String(calls[0]?.init?.body)).items;
		expect(sent).toHaveLength(2);
		expect(sent[0].episodes).toHaveLength(500);
		expect(sent[1].episodes).toEqual([{ season: 1, episode: 501, watched: true }]);
	});

	it('refuses a batch result it cannot read', async () => {
		const { fetcher } = stubBinding({
			[`${LIBRARY}`]: () => Response.json({ ok: true })
		});

		const error = await applyCommands(client(fetcher), [
			{ type: 'movie', id: 'tt0133093', removed: false }
		]).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(MarqueeError);
		expect((error as MarqueeError).status).toBe(200);
	});
});
