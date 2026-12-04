import { describe, expect, it } from 'vitest';
import { GET } from './+server';

type GetEvent = Parameters<typeof GET>[0];

describe('GET /api/whoami', () => {
	it('returns 401 when unauthenticated', async () => {
		const res = await GET({ locals: { user: null } } as unknown as GetEvent);
		expect(res.status).toBe(401);
	});

	it('returns the authenticated userId with no-store caching', async () => {
		const res = await GET({ locals: { user: { id: 'user-1' } } } as unknown as GetEvent);
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await res.json()).toEqual({ userId: 'user-1' });
	});
});
