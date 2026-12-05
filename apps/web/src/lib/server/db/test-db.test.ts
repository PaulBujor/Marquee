import { describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { users } from './schema';
import { createTestDb, D1_MAX_BIND_PARAMS } from './test-db';

describe('createTestDb D1 bind-parameter guard', () => {
	it('allows statements with up to 100 bound parameters', async () => {
		const db = createTestDb();
		const ids = Array.from({ length: D1_MAX_BIND_PARAMS }, (_, i) => `u-${i}`);
		await expect(db.select().from(users).where(inArray(users.id, ids))).resolves.toEqual([]);
	});

	it('throws D1_ERROR when a single statement binds more than 100 parameters', async () => {
		const db = createTestDb();
		const ids = Array.from({ length: D1_MAX_BIND_PARAMS + 1 }, (_, i) => `u-${i}`);
		await expect(db.select().from(users).where(inArray(users.id, ids))).rejects.toThrow(
			/D1_ERROR: too many SQL variables/
		);
	});
});
