import { describe, expect, it } from 'vitest';
import {
	StremioError,
	createLinkCode,
	datastoreGet,
	datastoreMeta,
	datastorePut,
	readLinkCode
} from './stremio';
import { libraryItem, stremioAccountApi } from './testing/stremio';

const API = 'https://api.strem.io/api';
const AUTH_KEY = 'marquee-test-auth-key';

const client = (fetchImpl: typeof fetch, authKey = AUTH_KEY) => ({
	stremioApi: API,
	authKey,
	fetchImpl
});

describe('datastoreGet', () => {
	it('reads the whole library, as the account API documents it', async () => {
		const items = [libraryItem(), libraryItem({ _id: 'tt0944947', type: 'series' })];
		const account = stremioAccountApi({ authKey: AUTH_KEY, items });

		expect(await datastoreGet(client(account.fetch))).toEqual(items);
		expect(account.requests).toEqual([
			{
				url: `${API}/datastoreGet`,
				body: { authKey: AUTH_KEY, collection: 'libraryItem', all: true }
			}
		]);
	});

	it('reads only the ids it is given, and answers nothing for an id Stremio lost', async () => {
		const items = [libraryItem(), libraryItem({ _id: 'tt0944947', type: 'series' })];
		const account = stremioAccountApi({ authKey: AUTH_KEY, items });

		expect(await datastoreGet(client(account.fetch), { ids: ['tt0944947', 'tt0000000'] })).toEqual([
			items[1]
		]);
		expect(account.requests).toEqual([
			{
				url: `${API}/datastoreGet`,
				body: { authKey: AUTH_KEY, collection: 'libraryItem', ids: ['tt0944947', 'tt0000000'] }
			}
		]);
	});

	it('refuses a 200 whose envelope is not the shape it reads', async () => {
		const fetchImpl = async () => Response.json({ result: { items: [] } });

		await expect(datastoreGet(client(fetchImpl as typeof fetch))).rejects.toMatchObject({
			name: 'StremioError',
			code: -1
		});
	});
});

describe('datastorePut', () => {
	it('writes whole items, and reads back exactly what it wrote', async () => {
		const account = stremioAccountApi({ authKey: AUTH_KEY });
		const item = libraryItem({ state: { watched: ['tt0133093'] } });

		await datastorePut(client(account.fetch), [item]);

		expect(account.requests[0]?.body).toEqual({
			authKey: AUTH_KEY,
			collection: 'libraryItem',
			changes: [item]
		});
		expect(await datastoreGet(client(account.fetch))).toEqual([item]);
	});

	it('splits a large batch into requests, and sends nothing for an empty one', async () => {
		const account = stremioAccountApi({ authKey: AUTH_KEY });
		const items = Array.from({ length: 120 }, (_, index) => libraryItem({ _id: `tt${index}` }));

		await datastorePut(client(account.fetch), items);

		const changes = account.requests.map(
			({ body }) => (body as { changes: unknown[] }).changes.length
		);
		expect(changes).toEqual([50, 50, 20]);

		await datastorePut(client(account.fetch), []);
		expect(account.requests).toHaveLength(3);
	});
});

describe('datastoreMeta', () => {
	it('reads the change index', async () => {
		const item = libraryItem({ _mtime: '2024-01-01T00:00:00.000Z' });
		const account = stremioAccountApi({ authKey: AUTH_KEY, items: [item] });

		expect(await datastoreMeta(client(account.fetch))).toEqual([
			[item._id, Date.parse(item._mtime!)]
		]);
	});

	// The body is a contract: `all` is not "every entry" here, it swaps the index for the whole
	// collection — measured against a real account, and the double answers it the same way.
	it('asks for the index with no options, because `all` would not be one', async () => {
		const item = libraryItem({ _mtime: '2024-01-01T00:00:00.000Z' });
		const account = stremioAccountApi({ authKey: AUTH_KEY, items: [item] });

		await datastoreMeta(client(account.fetch));

		expect(account.requests.map(({ body }) => body)).toEqual([
			{ authKey: AUTH_KEY, collection: 'libraryItem' }
		]);
	});
});

describe('a failed call', () => {
	// Stremio answers application errors with HTTP 200, so the envelope is the only signal.
	it('carries the envelope’s own code, including for a key it does not know', async () => {
		const account = stremioAccountApi({ authKey: AUTH_KEY });

		await expect(datastoreGet(client(account.fetch, 'somebody-elses-key'))).rejects.toEqual(
			expect.objectContaining({ name: 'StremioError', code: 5992, message: 'Sync disabled' })
		);
	});

	it('is code 0 when there was no answer at all', async () => {
		const fetchImpl = async () => {
			throw new TypeError('network down');
		};

		const failure = await datastoreGet(client(fetchImpl as typeof fetch)).catch(
			(error: unknown) => error
		);

		expect(failure).toBeInstanceOf(StremioError);
		expect(failure).toMatchObject({ code: 0 });
	});

	it('is code -1 when a 200 answer is not an envelope', async () => {
		const fetchImpl = async () => new Response('<html>maintenance</html>');

		await expect(datastoreMeta(client(fetchImpl as typeof fetch))).rejects.toMatchObject({
			code: -1
		});
	});

	it('preserves non-OK HTTP status codes on non-JSON error responses', async () => {
		const fetchImpl = async () => new Response('<html>rate limited</html>', { status: 429 });

		await expect(datastoreMeta(client(fetchImpl as typeof fetch))).rejects.toMatchObject({
			code: 429,
			message: 'Stremio answered HTTP 429'
		});
	});
});

describe('link.stremio.com pairing helpers', () => {
	it('creates a valid link session and rejects untrusted redirect/origin targets', async () => {
		const okFetch = async () =>
			Response.json({
				result: { code: 'KYV5', link: 'https://link.stremio.com/KYV5' }
			});
		expect(await createLinkCode({ fetchImpl: okFetch as typeof fetch })).toEqual({
			code: 'KYV5',
			link: 'https://link.stremio.com/KYV5'
		});

		const evilFetch = async () =>
			Response.json({
				result: { code: 'KYV5', link: 'https://evil.example/KYV5' }
			});
		await expect(createLinkCode({ fetchImpl: evilFetch as typeof fetch })).rejects.toMatchObject({
			code: -1
		});
	});

	it('returns pending on error code 101, resolves authKey when approved, and rejects malformed codes', async () => {
		const pendingFetch = async () =>
			Response.json({ error: { code: 101, message: 'Invalid or expired token' } });
		expect(await readLinkCode('KYV5', { fetchImpl: pendingFetch as typeof fetch })).toEqual({
			status: 'pending'
		});

		const approvedFetch = async () => Response.json({ result: { authKey: 'stremio-auth-123' } });
		expect(await readLinkCode('KYV5', { fetchImpl: approvedFetch as typeof fetch })).toEqual({
			status: 'ok',
			authKey: 'stremio-auth-123'
		});

		await expect(readLinkCode('bad-code!')).rejects.toMatchObject({ code: -1 });
	});
});
