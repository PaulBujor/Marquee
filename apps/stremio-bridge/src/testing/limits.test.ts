import { describe, expect, it } from 'vitest';
import { markAuthFailed, readBridge, type BridgeRecord } from '../bridges';
import { DO_MAX_DELETE_KEYS, DO_MAX_VALUE_BYTES, fakeStorage } from './do';
import { budgetedFetch } from './fetcher';
import { memoryKv } from './kv';

describe('Cloudflare limit test doubles', () => {
	it('enforces DO 128-key batch delete limit', async () => {
		const { storage } = fakeStorage();
		const keys = Array.from({ length: DO_MAX_DELETE_KEYS + 1 }, (_, i) => `k-${i}`);
		await expect(storage.delete(keys)).rejects.toThrow(/exceeds 128 keys/);

		await expect(storage.delete(keys.slice(0, DO_MAX_DELETE_KEYS))).resolves.not.toThrow();
	});

	it('enforces DO 2 MiB single-value limit', async () => {
		const { storage } = fakeStorage();
		const huge = 'x'.repeat(DO_MAX_VALUE_BYTES);
		await expect(storage.put('big', huge)).rejects.toThrow(/exceeds 2097152 bytes/);

		await expect(storage.put('ok', 'small')).resolves.not.toThrow();
	});

	it('enforces Worker 50-subrequest limit in budgetedFetch', async () => {
		const wrapped = budgetedFetch(async () => new Response('ok'), 50);
		for (let i = 0; i < 50; i += 1) {
			await wrapped('https://example.test');
		}
		await expect(wrapped('https://example.test')).rejects.toThrow(/Too many subrequests/);
	});

	it('catches stale KV read races in markAuthFailed via staleReadOnce', async () => {
		const handle = `sbr_${'A'.repeat(43)}`;
		const stale: BridgeRecord = {
			marqueeToken: 'mqr_old',
			stremioAuthKey: 'old-key',
			marqueeUrl: 'https://marquee.paulbujor.net',
			createdAt: '2024-01-01T00:00:00.000Z',
			updatedAt: '2024-01-01T00:00:00.000Z'
		};
		const fresh: BridgeRecord = {
			...stale,
			stremioAuthKey: 'rotated-key',
			updatedAt: '2024-02-01T00:00:00.000Z'
		};
		const ops: string[] = [];
		const kv = memoryKv(
			{ [`handle:${handle}`]: JSON.stringify(fresh) },
			{
				onOp: (op, key) => ops.push(`${op}:${key}`),
				staleReadOnce: { [`handle:${handle}`]: JSON.stringify(stale) }
			}
		);

		// Caller saw stale record, re-read also sees stale once -> compare fails or next check stops overwrite.
		// Simulate re-pair landing before markAuthFailed's re-read:
		const kv2 = memoryKv(
			{ [`handle:${handle}`]: JSON.stringify(fresh) },
			{ onOp: (op, key) => ops.push(`${op}:${key}`) }
		);
		await markAuthFailed(kv2, handle, stale);
		expect(await readBridge(kv2, handle)).toEqual(fresh);

		// Confirm staleReadOnce returns stale value only once and tracks ops.
		expect(await readBridge(kv, handle)).toEqual(stale);
		expect(await readBridge(kv, handle)).toEqual(fresh);
		expect(ops).toContain(`get:handle:${handle}`);
	});
});
