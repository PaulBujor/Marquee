import { isHttpError } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { GET } from './+server';

type GetEvent = Parameters<typeof GET>[0];

describe('GET /title/[type]/[id]/season/[season]', () => {
	it('404s when type is not show', async () => {
		try {
			await GET({
				locals: { user: { id: 'u1' } },
				params: { type: 'movie', id: '603', season: '1' }
			} as unknown as GetEvent);
			throw new Error('expected 404');
		} catch (err) {
			expect(isHttpError(err)).toBe(true);
			expect((err as { status: number }).status).toBe(404);
		}
	});
});
