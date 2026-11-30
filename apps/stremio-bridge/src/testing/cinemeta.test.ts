import { describe, expect, it } from 'vitest';
import { CINEMETA_API_URL, videoKeys } from '../cinemeta';
import { cinemetaApi } from './cinemeta';

const SERIES = 'tt0944947';
const KEYS = [`${SERIES}:1:1`, `${SERIES}:1:2`];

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

describe('videoKeys', () => {
	it('reads the ordering through the double', async () => {
		const api = cinemetaApi({ series: { [SERIES]: KEYS } });

		expect(
			await videoKeys({ cinemetaApi: CINEMETA_API_URL, fetchImpl: api.fetch }, SERIES)
		).toEqual(KEYS);
	});

	// Null is "no ordering", never "an empty catalogue": the merge reports it as a conflict.
	it('is null for a series the catalogue does not have', async () => {
		const api = cinemetaApi();

		expect(
			await videoKeys({ cinemetaApi: CINEMETA_API_URL, fetchImpl: api.fetch }, 'tt1')
		).toBeNull();
	});

	it('never asks about an id that is not an IMDb id', async () => {
		const api = cinemetaApi();

		expect(
			await videoKeys({ cinemetaApi: CINEMETA_API_URL, fetchImpl: api.fetch }, '../x')
		).toBeNull();
		expect(api.requests).toEqual([]);
	});

	it('drops a repeated video rather than giving two positions one key', async () => {
		const api = cinemetaApi({ series: { [SERIES]: [KEYS[0]!, KEYS[0]!, KEYS[1]!] } });

		expect(
			await videoKeys({ cinemetaApi: CINEMETA_API_URL, fetchImpl: api.fetch }, SERIES)
		).toEqual(KEYS);
	});
});
