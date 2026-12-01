import { shortHandle } from './bridges';
import type { HandleRoom } from './handle-room';

/**
 * Reads a handle's room status: what the last pass planned or applied.
 *
 * Best effort in the same sense as the nudge — a room that cannot be reached answers `null` rather
 * than failing the request, because a status read must never be the reason a pairing or a delivery
 * looks broken. Its own module for the same reason as `nudge.ts`: `handle-room.ts` imports
 * `cloudflare:workers`, which only workerd has.
 */
export async function readRoomStatus(
	rooms: DurableObjectNamespace<HandleRoom>,
	handle: string
): Promise<unknown | null> {
	try {
		const room = rooms.get(rooms.idFromName(handle));
		const response = await room.fetch('https://room/status');
		if (!response.ok) return null;
		return await response.json();
	} catch (error) {
		console.warn(
			`[room] ${shortHandle(handle)} status failed (${
				error instanceof Error ? error.name : 'unknown error'
			})`
		);
		return null;
	}
}
