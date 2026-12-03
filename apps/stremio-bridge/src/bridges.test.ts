import { describe, expect, it } from 'vitest';
import {
	clearAuthFailed,
	deleteBridge,
	isHandle,
	markAuthFailed,
	newHandle,
	readBridge,
	writeBridge,
	type BridgeRecord
} from './bridges';
import { memoryKv } from './testing/kv';

const record: BridgeRecord = {
	marqueeToken: 'mqr_token',
	stremioAuthKey: 'stremio-key',
	marqueeUrl: 'https://marquee.example',
	createdAt: '2026-01-01T00:00:00.000Z'
};

describe('handle', () => {
	it('mints 256 bits of base64url behind its prefix', () => {
		const handle = newHandle();

		expect(handle).toMatch(/^sbr_[A-Za-z0-9_-]{43}$/);
		expect(handle).toHaveLength(47);
	});

	it('never repeats', () => {
		const handles = new Set(Array.from({ length: 1000 }, () => newHandle()));

		expect(handles.size).toBe(1000);
	});

	// The handle is the only credential on the addon surface, so the gate in front of KV has to
	// accept exactly what newHandle() can produce — no wider, or a guessable id reaches a lookup.
	it('accepts only what it could have minted', () => {
		const valid = newHandle();
		expect(isHandle(valid)).toBe(true);

		const rejected = [
			'',
			'sbr_',
			valid.slice(1),
			`${valid}x`,
			valid.slice(0, -1),
			`${valid.slice(0, -1)}!`,
			valid.replace('sbr_', 'SBR_')
		];

		for (const bad of rejected) expect(isHandle(bad)).toBe(false);
	});
});

describe('bridge records', () => {
	it('round-trips through KV and reports an unknown handle as absent', async () => {
		const kv = memoryKv();
		const handle = newHandle();

		expect(await readBridge(kv, handle)).toBeNull();

		await writeBridge(kv, handle, record);

		expect(await readBridge(kv, handle)).toEqual(record);
		expect(await readBridge(kv, newHandle())).toBeNull();
	});

	it('replaces the credentials when the same handle is paired again', async () => {
		const kv = memoryKv();
		const handle = newHandle();
		const rotated = { ...record, stremioAuthKey: 'rotated' };

		await writeBridge(kv, handle, record);
		await writeBridge(kv, handle, rotated);

		expect(await readBridge(kv, handle)).toEqual(rotated);
	});

	it('forgets the handle entirely when it is unpaired', async () => {
		const kv = memoryKv();
		const handle = newHandle();

		await writeBridge(kv, handle, record);
		await deleteBridge(kv, handle);

		expect(await readBridge(kv, handle)).toBeNull();
	});
});

describe('the auth-failed stamp', () => {
	it('records the rejection once, and clears it again', async () => {
		const kv = memoryKv();
		const handle = newHandle();
		await writeBridge(kv, handle, record);

		await markAuthFailed(kv, handle, record);

		const stamped = await readBridge(kv, handle);
		expect(stamped?.authFailedAt).toEqual(expect.any(String));
		// A second pass must not move the timestamp: it says when the token stopped working.
		await markAuthFailed(kv, handle, stamped!);
		expect(await readBridge(kv, handle)).toEqual(stamped);

		await clearAuthFailed(kv, handle, stamped!);
		expect(await readBridge(kv, handle)).toEqual(record);
	});

	// The record is read minutes before the write, so a re-pair can land in between. Writing over
	// it would restore the credentials that re-pair has already replaced.
	it('refuses to write over a pairing that was replaced since it was read', async () => {
		const kv = memoryKv();
		const handle = newHandle();
		await writeBridge(kv, handle, record);

		const repaired = { ...record, marqueeToken: 'mqr_new', createdAt: '2026-02-01T00:00:00.000Z' };
		await writeBridge(kv, handle, repaired);

		await markAuthFailed(kv, handle, record);
		expect(await readBridge(kv, handle)).toEqual(repaired);

		await clearAuthFailed(kv, handle, { ...repaired, authFailedAt: 'stale' });
		expect(await readBridge(kv, handle)).toEqual(repaired);
	});

	it('refuses to revert a same-owner re-pair whose stremioAuthKey rotated with unchanged createdAt', async () => {
		const kv = memoryKv();
		const handle = newHandle();
		const original: BridgeRecord = { ...record, updatedAt: '2026-01-01T00:00:00.000Z' };
		await writeBridge(kv, handle, original);

		const rotated: BridgeRecord = {
			...original,
			stremioAuthKey: 'new-stremio-key',
			updatedAt: '2026-02-01T00:00:00.000Z'
		};
		await writeBridge(kv, handle, rotated);

		await markAuthFailed(kv, handle, original);
		expect(await readBridge(kv, handle)).toEqual(rotated);

		await clearAuthFailed(kv, handle, { ...original, authFailedAt: 'stale' });
		expect(await readBridge(kv, handle)).toEqual(rotated);
	});
});
