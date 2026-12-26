import { describe, expect, it } from 'vitest';
import { CINEMETA_API_URL, MISS_TTL_MS, freshMisses, metaOf, readMissesRecord } from '../cinemeta';
import { cinemetaApi } from './cinemeta';

const SERIES = 'tt0944947';
const MOVIE = 'tt0133093';
const KEYS = [`${SERIES}:1:1`, `${SERIES}:1:2`];

const client = (api: ReturnType<typeof cinemetaApi>) => ({
	cinemetaApi: CINEMETA_API_URL,
	fetchImpl: api.fetch
});

describe('cinemetaApi', () => {
	it('serves a series’ videos in the order it was given', async () => {
		const api = cinemetaApi({ series: { [SERIES]: KEYS } });

		const body = (await (
			await api.fetch(`${CINEMETA_API_URL}/meta/series/${SERIES}.json`)
		).json()) as { meta: { id: string; type: string; videos: { id: string }[] } };

		expect(body.meta.id).toBe(SERIES);
		expect(body.meta.type).toBe('series');
		expect(body.meta.videos.map((video) => video.id)).toEqual(KEYS);
		expect(api.requests).toEqual([`${CINEMETA_API_URL}/meta/series/${SERIES}.json`]);
	});

	it('answers 404 for an id it does not carry', async () => {
		const api = cinemetaApi();

		expect((await api.fetch(`${CINEMETA_API_URL}/meta/series/tt1.json`)).status).toBe(404);
	});
});

describe('metaOf', () => {
	it('reads the entry and its ordering through the double', async () => {
		const api = cinemetaApi({ series: { [SERIES]: KEYS }, names: { [SERIES]: 'Breaking Bad' } });

		expect(await metaOf(client(api), 'series', SERIES)).toEqual({
			outcome: 'found',
			meta: {
				name: 'Breaking Bad',
				poster: expect.stringContaining(SERIES),
				videos: KEYS
			}
		});
	});

	// Not "nothing to see yet": the catalogue answering 404 is an answer, and remembering it is what
	// stops a create from being re-asked on every pass.
	it('is missing for a title the catalogue does not carry', async () => {
		const api = cinemetaApi();

		expect(await metaOf(client(api), 'series', 'tt1')).toEqual({ outcome: 'missing' });
	});

	// The measured wrong-type answer: `tt0133093` as *series* is a 200 whose body carries no name.
	it('is missing for a 200 whose body has no name', async () => {
		const api = cinemetaApi({ unnamed: [SERIES] });

		expect(await metaOf(client(api), 'series', SERIES)).toEqual({ outcome: 'missing' });
	});

	it('is an error, not a miss, for a 5xx', async () => {
		const api = cinemetaApi({ errors: [SERIES] });

		const lookup = await metaOf(client(api), 'series', SERIES);

		expect(lookup.outcome).toBe('error');
		expect(lookup.outcome === 'error' && String(lookup.error)).toContain('500');
	});

	it('is an error, not a miss, when the request cannot be made', async () => {
		const lookup = await metaOf(
			{
				cinemetaApi: CINEMETA_API_URL,
				fetchImpl: async () => {
					throw new TypeError('network');
				}
			},
			'series',
			SERIES
		);

		expect(lookup).toMatchObject({ outcome: 'error', error: { name: 'TypeError' } });
	});

	it('never asks about an id that is not an IMDb id', async () => {
		const api = cinemetaApi();

		expect(await metaOf(client(api), 'series', '../x')).toEqual({ outcome: 'missing' });
		expect(api.requests).toEqual([]);
	});

	it('drops a repeated video rather than giving two positions one key', async () => {
		const api = cinemetaApi({ series: { [SERIES]: [KEYS[0]!, KEYS[0]!, KEYS[1]!] } });

		const lookup = await metaOf(client(api), 'series', SERIES);

		expect(lookup.outcome === 'found' && lookup.meta.videos).toEqual(KEYS);
	});

	it('sorts out-of-order videos by (season, episode, released) to match stremio-core', async () => {
		const fetchImpl = async () =>
			Response.json({
				meta: {
					id: SERIES,
					type: 'series',
					name: 'Breaking Bad',
					videos: [
						{ id: `${SERIES}:1:2`, season: 1, episode: 2, released: '2026-01-08T00:00:00Z' },
						{ id: `${SERIES}:0:1`, season: 0, episode: 1, released: '2026-04-01T00:00:00Z' },
						{ id: `${SERIES}:1:1`, season: 1, episode: 1, released: '2026-01-01T00:00:00Z' },
						{ id: `${SERIES}:none-b`, released: '2025-01-02T00:00:00Z' },
						{ id: `${SERIES}:none-a`, released: '2025-01-01T00:00:00Z' },
						{
							id: `${SERIES}:1:1-dup-earlier`,
							season: 1,
							episode: 1,
							released: '2025-12-31T00:00:00Z'
						},
						{ id: `${SERIES}:unreleased`, season: 1, episode: 3 },
						{ id: `${SERIES}:1:1`, season: 1, episode: 1, released: '2026-01-01T00:00:00Z' }
					]
				}
			});

		const lookup = await metaOf({ cinemetaApi: CINEMETA_API_URL, fetchImpl }, 'series', SERIES);

		expect(lookup.outcome === 'found' && lookup.meta.videos).toEqual([
			`${SERIES}:none-a`,
			`${SERIES}:none-b`,
			`${SERIES}:0:1`,
			`${SERIES}:1:1-dup-earlier`,
			`${SERIES}:1:1`,
			`${SERIES}:1:2`,
			`${SERIES}:unreleased`
		]);
	});
});

const MISS = { at: '2024-01-01T00:00:00.000Z' };
const record = { version: 1, items: { [MOVIE]: MISS } };

describe('readMissesRecord', () => {
	it('reads a record it wrote', () => {
		expect(readMissesRecord(record)).toEqual(record.items);
	});

	// One unreadable entry discards the record, so the pass asks about every title again rather than
	// believing a map it cannot account for.
	it.each([
		[undefined],
		[null],
		['nope'],
		[{ version: 2, items: {} }],
		[{ version: 1, items: 'nope' }],
		[{ version: 1, items: { [MOVIE]: { at: 'yesterday' } } }],
		[{ version: 1, items: { [MOVIE]: {} } }]
	])('is null for %o', (stored) => {
		expect(readMissesRecord(stored)).toBeNull();
	});
});

describe('freshMisses', () => {
	const now = Date.parse(MISS.at);

	it('keeps a miss inside the TTL', () => {
		expect(freshMisses({ [MOVIE]: MISS }, now + MISS_TTL_MS - 1)).toEqual(new Set([MOVIE]));
	});

	// The other half of the TTL being a memory rather than a tombstone: past it, the title is asked
	// about again.
	it('drops one that has expired', () => {
		expect(freshMisses({ [MOVIE]: MISS }, now + MISS_TTL_MS)).toEqual(new Set());
	});
});
