import type { HandleRoom } from '../handle-room';

/**
 * The slice of `DurableObjectNamespace` the bridge uses — `idFromName` + `get().nudge()` — with the
 * handle standing in for the opaque id, so what was nudged is assertable. Optionally broken, to
 * prove the nudge is best-effort.
 */
export function fakeRooms(options: { fail?: boolean } = {}): {
	binding: DurableObjectNamespace<HandleRoom>;
	nudged: string[];
	reset: string[];
} {
	const nudged: string[] = [];
	const reset: string[] = [];

	// SAFETY: nothing in src/ reaches a stub's other methods; `fetch` exists only so the shape is
	// recognisably a stub.
	const binding = {
		idFromName: (name: string) => name,
		get: (id: string) => ({
			nudge: async () => {
				if (options.fail) throw new Error('room unavailable');
				nudged.push(id);
			},
			reset: async () => {
				if (options.fail) throw new Error('room unavailable');
				reset.push(id);
			},
			fetch: async () => new Response('Not found', { status: 404 })
		})
	} as unknown as DurableObjectNamespace<HandleRoom>;

	return { binding, nudged, reset };
}
