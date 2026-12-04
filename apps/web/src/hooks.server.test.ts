import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setTestBindings } from '#lib/server/test/cloudflare-workers.js';

vi.mock('@sveltejs/kit/hooks', () => ({
	sequence:
		(
			...handlers: Array<
				(input: { event: unknown; resolve: (e: unknown) => Promise<Response> }) => Promise<Response>
			>
		) =>
		async ({ event, resolve }: { event: unknown; resolve: (e: unknown) => Promise<Response> }) => {
			let next = resolve;
			for (let i = handlers.length - 1; i >= 0; i--) {
				const fn = handlers[i];
				const downstream = next;
				next = (ev) => fn({ event: ev, resolve: downstream });
			}
			return next(event);
		}
}));

const { handle } = await import('./hooks.server');

type HandleInput = Parameters<typeof handle>[0];

function makeHandleEvent(opts: { pathname: string; ip?: string; cookie?: string }): HandleInput {
	const url = new URL(opts.pathname, 'https://marquee.test');
	const headers = new Headers();
	if (opts.ip) headers.set('cf-connecting-ip', opts.ip);
	if (opts.cookie) headers.set('cookie', opts.cookie);
	const request = new Request(url, { headers });
	const jar = new Map<string, string>();
	if (opts.cookie) {
		for (const part of opts.cookie.split(';')) {
			const [k, ...rest] = part.trim().split('=');
			if (k) jar.set(k, rest.join('='));
		}
	}
	return {
		event: {
			url,
			request,
			locals: { user: null, session: null },
			cookies: {
				get: (name: string) => jar.get(name),
				set: () => {},
				delete: () => {}
			}
		} as unknown as HandleInput['event'],
		resolve: async () => new Response('ok', { status: 200 })
	};
}

function assertBaselineSecurityHeaders(res: Response) {
	expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
	expect(res.headers.get('X-Frame-Options')).toBe('DENY');
	expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
	expect(res.headers.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=()');
	expect(res.headers.get('Strict-Transport-Security')).toBe('max-age=63072000; includeSubDomains');
}

describe('hooks.server handle sequence', () => {
	beforeEach(() => {
		setTestBindings({});
	});

	it('attaches baseline security headers on normal responses', async () => {
		const res = await handle(makeHandleEvent({ pathname: '/library' }));
		expect(res.status).toBe(200);
		assertBaselineSecurityHeaders(res);
	});

	it('attaches security headers on IP rate-limited 429 responses', async () => {
		setTestBindings({
			APP_RATE_LIMITER: { limit: async () => ({ success: false }) }
		});
		const res = await handle(makeHandleEvent({ pathname: '/library', ip: '203.0.113.5' }));
		expect(res.status).toBe(429);
		expect(res.headers.get('retry-after')).toBe('60');
		assertBaselineSecurityHeaders(res);
	});

	it('returns an un-thrown 404 with full security headers on unauthorized /admin/* requests', async () => {
		const res = await handle(makeHandleEvent({ pathname: '/admin/users' }));
		expect(res.status).toBe(404);
		assertBaselineSecurityHeaders(res);
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
	});
});
