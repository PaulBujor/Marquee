import { shortHandle } from './bridges';
import type { HandleRoom } from './handle-room';

/**
 * Nudges a handle's room, best effort by contract: the queue message that asked for it has already
 * been applied, and the pairing page has already stored its record, so a room that cannot be
 * reached must not fail either of them. The next nudge, or the next probe, picks the pass up.
 *
 * Its own module because `handle-room.ts` imports `cloudflare:workers`, which only workerd has.
 */
export async function nudgeRoom(
	rooms: DurableObjectNamespace<HandleRoom>,
	handle: string
): Promise<void> {
	try {
		await rooms.get(rooms.idFromName(handle)).nudge();
	} catch (error) {
		console.warn(
			`[room] ${shortHandle(handle)} nudge failed (${error instanceof Error ? error.name : 'unknown error'})`
		);
	}
}

/** Clears a handle's room storage and alarm when unpaired, best effort. */
export async function resetRoom(
	rooms: DurableObjectNamespace<HandleRoom>,
	handle: string
): Promise<void> {
	try {
		await rooms.get(rooms.idFromName(handle)).reset();
	} catch (error) {
		console.warn(
			`[room] ${shortHandle(handle)} reset failed (${error instanceof Error ? error.name : 'unknown error'})`
		);
	}
}
