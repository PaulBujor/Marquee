import { shortHandle } from './bridges';
import type { HandleRoom } from './handle-room';
import type { InboundMessage, Outcome } from './queue';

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

/** Routes inbound delivery through the handle's Durable Object so retries serialize with reconcile passes. */
export async function deliverToRoom(
	rooms: DurableObjectNamespace<HandleRoom>,
	body: InboundMessage
): Promise<Outcome> {
	try {
		return await rooms.get(rooms.idFromName(body.handle)).deliverInbound(body);
	} catch (error) {
		console.warn(
			`[room] ${shortHandle(body.handle)} deliverInbound failed (${error instanceof Error ? error.name : 'unknown error'})`
		);
		return 'retry';
	}
}
