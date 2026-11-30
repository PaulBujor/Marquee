import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newHandle, shortHandle } from './bridges';
import { nudgeRoom } from './nudge';
import { fakeRooms } from './testing/do';

beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('nudgeRoom', () => {
	it('nudges the room named after the handle', async () => {
		const rooms = fakeRooms();
		const handle = newHandle();

		await nudgeRoom(rooms.binding, handle);

		expect(rooms.nudged).toEqual([handle]);
	});

	// The contract the queue and the pairing page rely on: a room that cannot be reached is a log
	// line, never a failed message and never a failed pairing.
	it('swallows a room that cannot be reached', async () => {
		const rooms = fakeRooms({ fail: true });
		const handle = newHandle();

		await expect(nudgeRoom(rooms.binding, handle)).resolves.toBeUndefined();
		expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(shortHandle(handle)));
	});
});
