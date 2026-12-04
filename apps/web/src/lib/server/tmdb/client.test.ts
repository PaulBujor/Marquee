import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTmdbClient, TmdbError } from './client';
import type {
	TmdbMovieDetailsResponse,
	TmdbMultiSearchResponse,
	TmdbPersonResponse,
	TmdbSeasonDetailResponse,
	TmdbTvDetailsResponse
} from './types';

const SAMPLE: TmdbMultiSearchResponse = {
	page: 1,
	total_pages: 1,
	total_results: 3,
	results: [
		{
			id: 27205,
			media_type: 'movie',
			title: 'Inception',
			release_date: '2010-07-16',
			poster_path: '/inception.jpg',
			overview: 'A thief who steals corporate secrets.'
		},
		{
			id: 1396,
			media_type: 'tv',
			name: 'Breaking Bad',
			first_air_date: '2008-01-20',
			poster_path: null,
			overview: 'A chemistry teacher turned meth cook.'
		},
		{
			id: 500,
			media_type: 'person',
			name: 'Tom Cruise',
			profile_path: '/cruise.jpg',
			known_for_department: 'Acting',
			known_for: [{ title: 'Top Gun' }, { name: 'The Last Samurai' }]
		}
	]
};

function mockFetch(response: unknown, init: { ok?: boolean; status?: number } = {}) {
	const spy = vi.fn(
		async () =>
			new Response(JSON.stringify(response), {
				status: init.status ?? (init.ok === false ? 500 : 200)
			})
	);
	vi.stubGlobal('fetch', spy);
	return spy;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('createTmdbClient.search', () => {
	it('normalizes movies, shows and people, keeping TMDB relevance order', async () => {
		mockFetch(SAMPLE);
		const results = await createTmdbClient('key').search('anything');

		expect(results).toEqual([
			{
				kind: 'media',
				tmdbId: 27205,
				type: 'movie',
				title: 'Inception',
				year: 2010,
				posterPath: '/inception.jpg',
				overview: 'A thief who steals corporate secrets.'
			},
			{
				kind: 'media',
				tmdbId: 1396,
				type: 'show',
				title: 'Breaking Bad',
				year: 2008,
				posterPath: null,
				overview: 'A chemistry teacher turned meth cook.'
			},
			{
				kind: 'person',
				tmdbId: 500,
				name: 'Tom Cruise',
				profilePath: '/cruise.jpg',
				department: 'Acting',
				knownFor: ['Top Gun', 'The Last Samurai']
			}
		]);
	});

	it('keeps people from every department, not just acting', async () => {
		mockFetch({
			page: 1,
			total_pages: 1,
			total_results: 1,
			results: [
				{
					id: 525,
					media_type: 'person',
					name: 'Christopher Nolan',
					known_for_department: 'Directing'
				}
			]
		});
		expect(await createTmdbClient('key').search('nolan')).toEqual([
			{
				kind: 'person',
				tmdbId: 525,
				name: 'Christopher Nolan',
				profilePath: null,
				department: 'Directing',
				knownFor: []
			}
		]);
	});

	it('drops a media_type it has no way to render', async () => {
		mockFetch({
			page: 1,
			total_pages: 1,
			total_results: 1,
			results: [{ id: 9, media_type: 'collection', name: 'The Matrix Collection' }]
		});
		expect(await createTmdbClient('key').search('matrix')).toEqual([]);
	});

	it('sends the api key, query, and adult filter on the request URL', async () => {
		const spy = mockFetch(SAMPLE);
		await createTmdbClient('secret-key').search('the matrix');

		const [firstArg] = spy.mock.calls[0] as unknown as [URL | string];
		const url = new URL(String(firstArg));
		expect(url.origin + url.pathname).toBe('https://api.themoviedb.org/3/search/multi');
		expect(url.searchParams.get('api_key')).toBe('secret-key');
		expect(url.searchParams.get('query')).toBe('the matrix');
		expect(url.searchParams.get('include_adult')).toBe('false');
	});

	it('trims the query and skips the network call when it is blank', async () => {
		const spy = mockFetch(SAMPLE);
		expect(await createTmdbClient('key').search('   ')).toEqual([]);
		expect(spy).not.toHaveBeenCalled();
	});

	it('leaves year null when TMDB has no date', async () => {
		mockFetch({
			page: 1,
			total_pages: 1,
			total_results: 1,
			results: [{ id: 1, media_type: 'movie', title: 'Untitled' }]
		});
		const [result] = await createTmdbClient('key').search('x');
		expect(result).toMatchObject({ kind: 'media', year: null });
	});

	it('throws TmdbError on a non-2xx response', async () => {
		mockFetch({}, { status: 401 });
		await expect(createTmdbClient('bad').search('x')).rejects.toMatchObject({
			name: 'TmdbError',
			status: 401
		});
	});

	it('wraps a network failure as a 502 TmdbError', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				throw new Error('ECONNRESET');
			})
		);
		await expect(createTmdbClient('key').search('x')).rejects.toBeInstanceOf(TmdbError);
	});
});

const MOVIE_DETAILS: TmdbMovieDetailsResponse = {
	id: 27205,
	title: 'Inception',
	release_date: '2010-07-16',
	overview: 'A thief who steals corporate secrets.',
	poster_path: '/inception.jpg',
	backdrop_path: '/inception-backdrop.jpg',
	vote_average: 8.4,
	vote_count: 34000,
	runtime: 148,
	genres: [
		{ id: 28, name: 'Action' },
		{ id: 878, name: 'Science Fiction' }
	],
	credits: {
		cast: [
			{ id: 1, name: 'Leonardo DiCaprio', character: 'Cobb', profile_path: '/leo.jpg', order: 0 },
			{ id: 2, name: 'Elliot Page', character: 'Ariadne', profile_path: null, order: 1 }
		],
		crew: [
			{ id: 10, name: 'Christopher Nolan', job: 'Director', department: 'Directing' },
			{ id: 10, name: 'Christopher Nolan', job: 'Writer', department: 'Writing' },
			{ id: 11, name: 'Emma Thomas', job: 'Producer', department: 'Production' },
			{ id: 12, name: 'Lighting Tech', job: 'Best Boy', department: 'Lighting' }
		]
	},
	images: { backdrops: [{ file_path: '/b1.jpg' }], posters: [{ file_path: '/p1.jpg' }] },
	videos: {
		results: [
			{ key: 'teaser1', name: 'Teaser', site: 'YouTube', type: 'Teaser' },
			{ key: 'dQw4w9WgXcQ', name: 'Official Trailer', site: 'YouTube', type: 'Trailer' }
		]
	},
	external_ids: { imdb_id: 'tt1375666' }
};

const TV_DETAILS: TmdbTvDetailsResponse = {
	id: 1396,
	name: 'Breaking Bad',
	first_air_date: '2008-01-20',
	last_air_date: '2013-09-29',
	status: 'Ended',
	in_production: false,
	created_by: [{ id: 20, name: 'Vince Gilligan' }],
	overview: 'A chemistry teacher turned meth cook.',
	poster_path: '/bb.jpg',
	backdrop_path: '/bb-backdrop.jpg',
	vote_average: 8.9,
	vote_count: 12000,
	episode_run_time: [47, 45],
	genres: [{ id: 18, name: 'Drama' }],
	credits: {
		cast: [{ id: 3, name: 'Bryan Cranston', character: 'Walter White', profile_path: '/bc.jpg' }]
	},
	videos: {
		results: [{ key: 'abcdefghijk', name: 'Trailer', site: 'YouTube', type: 'Trailer' }]
	},
	seasons: [
		{
			season_number: 0,
			name: 'Specials',
			episode_count: 8,
			air_date: '2009-02-17',
			poster_path: '/s0.jpg',
			overview: 'Extras.'
		},
		{
			season_number: 1,
			name: 'Season 1',
			episode_count: 7,
			air_date: '2008-01-20',
			poster_path: '/s1.jpg',
			overview: 'The beginning.'
		}
	]
};

const SEASON_DETAILS: TmdbSeasonDetailResponse = {
	season_number: 1,
	name: 'Season 1',
	overview: 'The beginning.',
	episodes: [
		{
			episode_number: 1,
			name: 'Pilot',
			air_date: '2008-01-20',
			overview: 'Walt cooks.',
			still_path: '/e1.jpg',
			runtime: 58
		},
		{
			episode_number: 2,
			name: "Cat's in the Bag...",
			air_date: '2008-01-27',
			overview: 'Cleanup.',
			still_path: null,
			runtime: 48
		}
	]
};

describe('createTmdbClient.getDetails', () => {
	it('normalizes a movie detail', async () => {
		mockFetch(MOVIE_DETAILS);
		const detail = await createTmdbClient('key').getDetails('movie', 27205);

		expect(detail).toEqual({
			tmdbId: 27205,
			imdbId: 'tt1375666',
			type: 'movie',
			title: 'Inception',
			year: 2010,
			overview: 'A thief who steals corporate secrets.',
			posterPath: '/inception.jpg',
			backdropPath: '/inception-backdrop.jpg',
			rating: 8.4,
			voteCount: 34000,
			runtime: 148,
			genres: ['Action', 'Science Fiction'],
			cast: [
				{ id: 1, name: 'Leonardo DiCaprio', character: 'Cobb', profilePath: '/leo.jpg' },
				{ id: 2, name: 'Elliot Page', character: 'Ariadne', profilePath: null }
			],
			director: { id: 10, name: 'Christopher Nolan' },
			writers: [{ id: 10, name: 'Christopher Nolan' }],
			producers: [{ id: 11, name: 'Emma Thomas' }],
			creators: [],
			trailer: { key: 'dQw4w9WgXcQ', name: 'Official Trailer' },
			releaseDate: '2010-07-16',
			status: null,
			inProduction: null,
			firstAirDate: null,
			lastAirDate: null,
			seasons: [],
			similar: []
		});
	});

	it('normalizes a show detail (name/first_air_date/status/in_production)', async () => {
		mockFetch(TV_DETAILS);
		const detail = await createTmdbClient('key').getDetails('show', 1396);

		expect(detail).toMatchObject({
			tmdbId: 1396,
			type: 'show',
			title: 'Breaking Bad',
			year: 2008,
			runtime: 47,
			genres: ['Drama'],
			trailer: { key: 'abcdefghijk', name: 'Trailer' },
			releaseDate: null,
			status: 'Ended',
			inProduction: false,
			firstAirDate: '2008-01-20',
			lastAirDate: '2013-09-29',
			director: null,
			writers: [],
			producers: [],
			creators: [{ id: 20, name: 'Vince Gilligan' }]
		});
		expect(detail.cast).toEqual([
			{ id: 3, name: 'Bryan Cranston', character: 'Walter White', profilePath: '/bc.jpg' }
		]);
		expect(detail.seasons).toEqual([
			{
				seasonNumber: 0,
				name: 'Specials',
				episodeCount: 8,
				airDate: '2009-02-17',
				posterPath: '/s0.jpg',
				overview: 'Extras.'
			},
			{
				seasonNumber: 1,
				name: 'Season 1',
				episodeCount: 7,
				airDate: '2008-01-20',
				posterPath: '/s1.jpg',
				overview: 'The beginning.'
			}
		]);
	});

	it('leaves seasons empty for movies', async () => {
		mockFetch(MOVIE_DETAILS);
		const detail = await createTmdbClient('key').getDetails('movie', 27205);
		expect(detail.seasons).toEqual([]);
	});

	it('merges recommendations + similar, deduped, poster-only, self excluded', async () => {
		mockFetch({
			...MOVIE_DETAILS,
			recommendations: {
				results: [
					{ id: 100, title: 'Rec One', release_date: '2011-05-01', poster_path: '/r1.jpg' },
					{ id: 101, title: 'No Poster', release_date: '2012-01-01', poster_path: null }
				]
			},
			similar: {
				results: [
					{ id: 100, title: 'Rec One (dupe)', poster_path: '/r1.jpg' },
					{ id: 27205, title: 'Itself', poster_path: '/self.jpg' },
					{ id: 200, title: 'Sim Two', release_date: '2013-03-03', poster_path: '/s2.jpg' }
				]
			}
		});
		const detail = await createTmdbClient('key').getDetails('movie', 27205);
		expect(detail.similar).toEqual([
			{
				tmdbId: 100,
				type: 'movie',
				title: 'Rec One',
				year: 2011,
				posterPath: '/r1.jpg',
				overview: ''
			},
			{
				tmdbId: 200,
				type: 'movie',
				title: 'Sim Two',
				year: 2013,
				posterPath: '/s2.jpg',
				overview: ''
			}
		]);
	});

	it('requests the movie path with the append_to_response param', async () => {
		const spy = mockFetch(MOVIE_DETAILS);
		await createTmdbClient('secret-key').getDetails('movie', 27205);

		const [firstArg] = spy.mock.calls[0] as unknown as [URL | string];
		const url = new URL(String(firstArg));
		expect(url.origin + url.pathname).toBe('https://api.themoviedb.org/3/movie/27205');
		expect(url.searchParams.get('api_key')).toBe('secret-key');
		expect(url.searchParams.get('append_to_response')).toBe(
			'credits,images,videos,recommendations,similar,external_ids'
		);
	});

	it('requests the tv path for shows', async () => {
		const spy = mockFetch(TV_DETAILS);
		await createTmdbClient('key').getDetails('show', 1396);

		const [firstArg] = spy.mock.calls[0] as unknown as [URL | string];
		const url = new URL(String(firstArg));
		expect(url.origin + url.pathname).toBe('https://api.themoviedb.org/3/tv/1396');
	});

	it('picks the first YouTube Trailer, ignoring non-YouTube and non-Trailer videos', async () => {
		mockFetch({
			...MOVIE_DETAILS,
			videos: {
				results: [
					{ key: 'vimeo1', name: 'Vimeo Trailer', site: 'Vimeo', type: 'Trailer' },
					{ key: 'clip1', name: 'Clip', site: 'YouTube', type: 'Clip' },
					{ key: 'ytFirst1234', name: 'First YT Trailer', site: 'YouTube', type: 'Trailer' },
					{ key: 'ytSecond123', name: 'Second YT Trailer', site: 'YouTube', type: 'Trailer' }
				]
			}
		});
		const detail = await createTmdbClient('key').getDetails('movie', 1);
		expect(detail.trailer).toEqual({ key: 'ytFirst1234', name: 'First YT Trailer' });
	});

	it('rejects malformed YouTube trailer keys and falls back to the next valid trailer or null', async () => {
		mockFetch({
			...MOVIE_DETAILS,
			videos: {
				results: [
					{ key: '../bad?key=', name: 'Bad', site: 'YouTube', type: 'Trailer' },
					{ key: 'short', name: 'Too Short', site: 'YouTube', type: 'Trailer' },
					{ key: 'validKey_12', name: 'Valid Trailer', site: 'YouTube', type: 'Trailer' }
				]
			}
		});
		const valid = await createTmdbClient('key').getDetails('movie', 1);
		expect(valid.trailer).toEqual({ key: 'validKey_12', name: 'Valid Trailer' });

		mockFetch({
			...MOVIE_DETAILS,
			videos: { results: [{ key: 'not-valid!', name: 'Bad', site: 'YouTube', type: 'Trailer' }] }
		});
		const none = await createTmdbClient('key').getDetails('movie', 1);
		expect(none.trailer).toBeNull();
	});

	it('normalizes empty-string dates to null on movies, shows, and episodes', async () => {
		mockFetch({ ...MOVIE_DETAILS, release_date: '' });
		const movie = await createTmdbClient('key').getDetails('movie', 27205);
		expect(movie.releaseDate).toBeNull();

		mockFetch({
			...TV_DETAILS,
			first_air_date: '',
			last_air_date: '',
			seasons: [{ ...TV_DETAILS.seasons![0], air_date: '' }]
		});
		const show = await createTmdbClient('key').getDetails('show', 1396);
		expect(show.firstAirDate).toBeNull();
		expect(show.lastAirDate).toBeNull();
		expect(show.seasons[0].airDate).toBeNull();

		mockFetch({
			...SEASON_DETAILS,
			episodes: [{ ...SEASON_DETAILS.episodes![0], air_date: '' }]
		});
		const season = await createTmdbClient('key').getSeason(1396, 1);
		expect(season.episodes[0].airDate).toBeNull();
	});

	it('leaves trailer null when there is no YouTube trailer', async () => {
		mockFetch({
			...MOVIE_DETAILS,
			videos: { results: [{ key: 'x', name: 'Teaser', site: 'YouTube', type: 'Teaser' }] }
		});
		const detail = await createTmdbClient('key').getDetails('movie', 1);
		expect(detail.trailer).toBeNull();
	});

	it('caps cast at the top 10', async () => {
		const cast = Array.from({ length: 25 }, (_, i) => ({
			id: i,
			name: `Actor ${i}`,
			character: `Role ${i}`,
			profile_path: null,
			order: i
		}));
		mockFetch({ ...MOVIE_DETAILS, credits: { cast } });
		const detail = await createTmdbClient('key').getDetails('movie', 1);
		expect(detail.cast).toHaveLength(10);
		expect(detail.cast[0].name).toBe('Actor 0');
		expect(detail.cast[9].name).toBe('Actor 9');
	});

	it('handles missing optional fields gracefully', async () => {
		mockFetch({ id: 1, title: 'Bare' });
		const detail = await createTmdbClient('key').getDetails('movie', 1);
		expect(detail).toEqual({
			tmdbId: 1,
			imdbId: null,
			type: 'movie',
			title: 'Bare',
			year: null,
			overview: '',
			posterPath: null,
			backdropPath: null,
			rating: null,
			voteCount: 0,
			runtime: null,
			genres: [],
			cast: [],
			director: null,
			writers: [],
			producers: [],
			creators: [],
			trailer: null,
			releaseDate: null,
			status: null,
			inProduction: null,
			firstAirDate: null,
			lastAirDate: null,
			seasons: [],
			similar: []
		});
	});

	it('maps external_ids.imdb_id to imdbId', async () => {
		mockFetch({ ...MOVIE_DETAILS, external_ids: { imdb_id: 'tt0133093' } });
		const detail = await createTmdbClient('key').getDetails('movie', 27205);
		expect(detail.imdbId).toBe('tt0133093');
	});

	it('leaves imdbId null when external_ids is absent or imdb_id is empty', async () => {
		mockFetch({ ...MOVIE_DETAILS, external_ids: undefined });
		expect((await createTmdbClient('key').getDetails('movie', 27205)).imdbId).toBeNull();

		mockFetch({ ...MOVIE_DETAILS, external_ids: { imdb_id: '' } });
		expect((await createTmdbClient('key').getDetails('movie', 27205)).imdbId).toBeNull();
	});

	it('treats a zero vote_average as unrated (null)', async () => {
		mockFetch({ ...MOVIE_DETAILS, vote_average: 0, vote_count: 0 });
		const detail = await createTmdbClient('key').getDetails('movie', 1);
		expect(detail.rating).toBeNull();
	});

	it('throws TmdbError on a non-2xx response', async () => {
		mockFetch({}, { status: 404 });
		await expect(createTmdbClient('key').getDetails('movie', 999)).rejects.toMatchObject({
			name: 'TmdbError',
			status: 404
		});
	});
});

const PERSON: TmdbPersonResponse = {
	id: 10,
	name: 'Christopher Nolan',
	biography: 'A director.',
	birthday: '1970-07-30',
	deathday: null,
	place_of_birth: 'London, England, UK',
	known_for_department: 'Directing',
	profile_path: '/nolan.jpg',
	combined_credits: {
		cast: [
			{
				id: 27205,
				media_type: 'movie',
				title: 'Inception',
				release_date: '2010-07-16',
				poster_path: '/inception.jpg',
				character: 'Man on beach'
			}
		],
		crew: [
			// Same title as the cast row above — merges into one credit carrying both roles.
			{
				id: 27205,
				media_type: 'movie',
				title: 'Inception',
				release_date: '2010-07-16',
				poster_path: '/inception.jpg',
				job: 'Director'
			},
			{
				id: 155,
				media_type: 'movie',
				title: 'The Dark Knight',
				release_date: '2008-07-14',
				poster_path: '/tdk.jpg',
				job: 'Director'
			}
		]
	}
};

describe('createTmdbClient.getPerson', () => {
	it('normalizes the person and their released credits, newest first', async () => {
		mockFetch(PERSON);
		const result = await createTmdbClient('key').getPerson(10);

		expect(result.person).toEqual({
			tmdbId: 10,
			name: 'Christopher Nolan',
			biography: 'A director.',
			birthday: '1970-07-30',
			deathday: null,
			placeOfBirth: 'London, England, UK',
			knownForDepartment: 'Directing',
			profilePath: '/nolan.jpg'
		});
		expect(result.credits).toEqual([
			{
				tmdbId: 27205,
				type: 'movie',
				title: 'Inception',
				year: 2010,
				date: '2010-07-16',
				posterPath: '/inception.jpg',
				role: 'Man on beach, Director'
			},
			{
				tmdbId: 155,
				type: 'movie',
				title: 'The Dark Knight',
				year: 2008,
				date: '2008-07-14',
				posterPath: '/tdk.jpg',
				role: 'Director'
			}
		]);
		expect(result).toMatchObject({ upcoming: [], page: 1, totalPages: 1, total: 2 });
	});

	it('requests /person/{id} with combined_credits appended', async () => {
		const spy = mockFetch(PERSON);
		await createTmdbClient('secret-key').getPerson(10);

		const [firstArg] = spy.mock.calls[0] as unknown as [URL | string];
		const url = new URL(String(firstArg));
		expect(url.origin + url.pathname).toBe('https://api.themoviedb.org/3/person/10');
		expect(url.searchParams.get('api_key')).toBe('secret-key');
		expect(url.searchParams.get('append_to_response')).toBe('combined_credits');
	});

	it('splits future and undated work into upcoming, soonest first and undated last', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2020-06-15T00:00:00Z'));
		try {
			mockFetch({
				id: 1,
				combined_credits: {
					crew: [
						{ id: 3, media_type: 'movie', title: 'Later', release_date: '2021-01-01' },
						{ id: 1, media_type: 'movie', title: 'Unannounced' },
						{ id: 2, media_type: 'tv', name: 'Soon', first_air_date: '2020-09-01' },
						{ id: 4, media_type: 'movie', title: 'Out already', release_date: '2019-01-01' }
					]
				}
			});
			const result = await createTmdbClient('key').getPerson(1);

			expect(result.upcoming.map((c) => c.title)).toEqual(['Soon', 'Later', 'Unannounced']);
			expect(result.credits.map((c) => c.title)).toEqual(['Out already']);
			expect(result.total).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('treats a title released today as released, not upcoming', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2020-06-15T12:00:00Z'));
		try {
			mockFetch({
				id: 1,
				combined_credits: {
					cast: [{ id: 9, media_type: 'movie', title: 'Out today', release_date: '2020-06-15' }]
				}
			});
			const result = await createTmdbClient('key').getPerson(1);
			expect(result.upcoming).toEqual([]);
			expect(result.credits).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('pages released credits, clamping a page beyond the end', async () => {
		const crew = Array.from({ length: 45 }, (_, i) => ({
			id: i,
			media_type: 'movie' as const,
			title: `Film ${i}`,
			release_date: `19${String(99 - i).padStart(2, '0')}-01-01`,
			job: 'Director'
		}));
		mockFetch({ id: 1, combined_credits: { crew } });
		const client = createTmdbClient('key');

		const first = await client.getPerson(1, 1);
		expect(first).toMatchObject({ page: 1, totalPages: 3, total: 45 });
		expect(first.credits).toHaveLength(20);
		expect(first.credits[0].title).toBe('Film 0');

		const last = await client.getPerson(1, 3);
		expect(last.credits).toHaveLength(5);
		expect(last.credits[0].title).toBe('Film 40');

		const beyond = await client.getPerson(1, 99);
		expect(beyond).toMatchObject({ page: 3, totalPages: 3 });
	});

	it('handles a person with no credits at all', async () => {
		mockFetch({ id: 1 });
		const result = await createTmdbClient('key').getPerson(1);

		expect(result.person).toMatchObject({ name: '', biography: '', profilePath: null });
		expect(result).toMatchObject({ upcoming: [], credits: [], page: 1, totalPages: 1, total: 0 });
	});

	it('drops rows whose media_type is neither movie nor tv', async () => {
		mockFetch({
			id: 1,
			combined_credits: {
				cast: [{ id: 5, media_type: 'person', name: 'Nonsense', character: 'Self' }]
			}
		});
		const result = await createTmdbClient('key').getPerson(1);
		expect(result.credits).toEqual([]);
		expect(result.upcoming).toEqual([]);
	});

	it('throws TmdbError on a non-2xx response', async () => {
		mockFetch({}, { status: 404 });
		await expect(createTmdbClient('key').getPerson(999)).rejects.toMatchObject({
			name: 'TmdbError',
			status: 404
		});
	});
});

describe('createTmdbClient.getSeason', () => {
	it('normalizes a season with its episodes', async () => {
		mockFetch(SEASON_DETAILS);
		const season = await createTmdbClient('key').getSeason(1396, 1);

		expect(season).toEqual({
			seasonNumber: 1,
			name: 'Season 1',
			overview: 'The beginning.',
			episodes: [
				{
					episodeNumber: 1,
					name: 'Pilot',
					airDate: '2008-01-20',
					overview: 'Walt cooks.',
					stillPath: '/e1.jpg',
					runtime: 58
				},
				{
					episodeNumber: 2,
					name: "Cat's in the Bag...",
					airDate: '2008-01-27',
					overview: 'Cleanup.',
					stillPath: null,
					runtime: 48
				}
			]
		});
	});

	it('requests the /tv/{id}/season/{n} path', async () => {
		const spy = mockFetch(SEASON_DETAILS);
		await createTmdbClient('key').getSeason(1396, 2);

		const [firstArg] = spy.mock.calls[0] as unknown as [URL | string];
		const url = new URL(String(firstArg));
		expect(url.origin + url.pathname).toBe('https://api.themoviedb.org/3/tv/1396/season/2');
	});

	it('handles a season with no episodes', async () => {
		mockFetch({ season_number: 3, name: 'Season 3' });
		const season = await createTmdbClient('key').getSeason(1396, 3);
		expect(season).toEqual({ seasonNumber: 3, name: 'Season 3', overview: '', episodes: [] });
	});

	it('normalizes a missing overview to an empty string, not undefined', async () => {
		mockFetch({ season_number: 4, name: 'Season 4', overview: '' });
		const season = await createTmdbClient('key').getSeason(1396, 4);
		expect(season.overview).toBe('');
	});

	it('throws TmdbError on a non-2xx response', async () => {
		mockFetch({}, { status: 404 });
		await expect(createTmdbClient('key').getSeason(1396, 99)).rejects.toMatchObject({
			name: 'TmdbError',
			status: 404
		});
	});
});

describe('createTmdbClient.externalIds', () => {
	it('requests the per-title external ids path, not a details payload', async () => {
		const spy = mockFetch({ id: 27205, imdb_id: 'tt1375666' });
		await createTmdbClient('secret-key').externalIds('movie', 27205);
		await createTmdbClient('secret-key').externalIds('show', 1396);

		const urls = (spy.mock.calls as unknown as [URL | string][]).map(
			([arg]) => new URL(String(arg))
		);
		expect(urls.map((url) => `${url.origin}${url.pathname}`)).toEqual([
			'https://api.themoviedb.org/3/movie/27205/external_ids',
			'https://api.themoviedb.org/3/tv/1396/external_ids'
		]);
		// A full hydrate would append seasons, credits and images — this asks for the id alone.
		expect(urls.map((url) => url.search)).toEqual(['?api_key=secret-key', '?api_key=secret-key']);
	});

	it('returns the IMDb id when TMDB has one', async () => {
		mockFetch({ id: 27205, imdb_id: 'tt1375666' });
		expect(await createTmdbClient('key').externalIds('movie', 27205)).toBe('tt1375666');
	});

	it('returns null when imdb_id is null or an empty string', async () => {
		mockFetch({ id: 27205, imdb_id: null });
		expect(await createTmdbClient('key').externalIds('movie', 27205)).toBeNull();

		mockFetch({ id: 1396, imdb_id: '' });
		expect(await createTmdbClient('key').externalIds('show', 1396)).toBeNull();

		mockFetch({ id: 1396 });
		expect(await createTmdbClient('key').externalIds('show', 1396)).toBeNull();
	});

	it('throws rather than returning null when TMDB fails', async () => {
		// A failed lookup must be distinguishable from a title with no IMDb id.
		mockFetch({}, { status: 401 });
		await expect(createTmdbClient('bad').externalIds('movie', 27205)).rejects.toMatchObject({
			name: 'TmdbError',
			status: 401
		});
	});
});

describe('createTmdbClient.findByExternalId', () => {
	it('asks /find with an imdb source, for ids alone rather than a details payload', async () => {
		const spy = mockFetch({ movie_results: [{ id: 603 }] });
		await createTmdbClient('secret-key').findByExternalId('tt0133093');

		const [arg] = (spy.mock.calls as unknown as [URL | string][])[0];
		const url = new URL(String(arg));
		expect(`${url.origin}${url.pathname}`).toBe('https://api.themoviedb.org/3/find/tt0133093');
		expect(url.searchParams.get('external_source')).toBe('imdb_id');
		expect(url.searchParams.has('append_to_response')).toBe(false);
	});

	it('splits the results by media type', async () => {
		mockFetch({ movie_results: [{ id: 603 }, { id: 604 }], tv_results: [{ id: 1396 }] });

		expect(await createTmdbClient('key').findByExternalId('tt0133093')).toEqual({
			movieIds: [603, 604],
			showIds: [1396]
		});
	});

	it('reports an absent result list and an empty one the same way', async () => {
		mockFetch({ movie_results: [{ id: 603 }] });
		expect(await createTmdbClient('key').findByExternalId('tt0133093')).toEqual({
			movieIds: [603],
			showIds: []
		});

		mockFetch({});
		expect(await createTmdbClient('key').findByExternalId('tt0133093')).toEqual({
			movieIds: [],
			showIds: []
		});

		mockFetch({ movie_results: [], tv_results: [] });
		expect(await createTmdbClient('key').findByExternalId('tt0133093')).toEqual({
			movieIds: [],
			showIds: []
		});
	});

	it('throws on a result whose id is not a number', async () => {
		mockFetch({ movie_results: [{ id: 'tt0133093' }] });

		await expect(createTmdbClient('key').findByExternalId('tt0133093')).rejects.toMatchObject({
			name: 'TmdbError',
			status: 502
		});
	});

	it('throws rather than reporting an empty result when TMDB fails', async () => {
		mockFetch({}, { status: 500 });

		await expect(createTmdbClient('key').findByExternalId('tt0133093')).rejects.toMatchObject({
			name: 'TmdbError',
			status: 500
		});
	});

	it('does not trip the circuit breaker on repeated 404 responses', async () => {
		const spy = mockFetch({}, { status: 404 });
		const client = createTmdbClient('key');

		for (let i = 0; i < 6; i++) {
			await expect(client.getDetails('movie', i + 1)).rejects.toMatchObject({
				name: 'TmdbError',
				status: 404
			});
		}
		expect(spy).toHaveBeenCalledTimes(6);
	});
});
