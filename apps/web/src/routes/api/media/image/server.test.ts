import { afterEach, describe, expect, it, vi } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { GET } from './+server';

type GetEvent = Parameters<typeof GET>[0];

function makeEvent(
	params: Record<string, string>,
	user: { id: string } | null = { id: 'u1' }
): GetEvent {
	const url = new URL('https://marquee.test/api/media/image');
	for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
	return { url, locals: { user } } as unknown as GetEvent;
}

async function thrownBy(run: () => unknown): Promise<{ status: number }> {
	try {
		await run();
		throw new Error('expected error throw');
	} catch (err) {
		if (isHttpError(err)) return err;
		throw err;
	}
}

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
	vi.restoreAllMocks();
});

describe('GET /api/media/image', () => {
	it('401s when unauthenticated', async () => {
		const err = await thrownBy(() => GET(makeEvent({ size: 'w342', path: '/poster.jpg' }, null)));
		expect(err.status).toBe(401);
	});

	it('400s on disallowed sizes or path traversal', async () => {
		for (const params of [
			{ size: 'w999', path: '/poster.jpg' },
			{ size: 'w342', path: '/../../etc/passwd.jpg' },
			{ size: 'w342', path: '/vector.svg' },
			{ size: 'w342', path: 'no-leading-slash.jpg' }
		]) {
			const err = await thrownBy(() => GET(makeEvent(params)));
			expect(err.status).toBe(400);
		}
	});

	it('502s when upstream returns SVG instead of a safe raster image', async () => {
		globalThis.fetch = vi.fn(
			async () =>
				new Response('<svg></svg>', {
					status: 200,
					headers: { 'content-type': 'image/svg+xml; charset=utf-8' }
				})
		) as unknown as typeof fetch;

		const err = await thrownBy(() => GET(makeEvent({ size: 'w342', path: '/poster.jpg' })));
		expect(err.status).toBe(502);
	});

	it('proxies allowed raster images with private immutable caching', async () => {
		globalThis.fetch = vi.fn(
			async () =>
				new Response(new Uint8Array([1, 2, 3]), {
					status: 200,
					headers: { 'content-type': 'image/jpeg; charset=binary' }
				})
		) as unknown as typeof fetch;

		const res = await GET(makeEvent({ size: 'w342', path: '/poster.jpg' }));
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('image/jpeg');
		expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
	});
});
