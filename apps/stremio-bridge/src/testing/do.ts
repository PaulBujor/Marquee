import type { HandleRoom } from '../handle-room';
import type { InboundMessage, Outcome } from '../queue';

export const DO_MAX_DELETE_KEYS = 128;
export const DO_MAX_VALUE_BYTES = 2 * 1024 * 1024;

/** In-memory slice of `DurableObjectStorage` enforcing Cloudflare's delete-batch and value-size caps. */
export function fakeStorage(options: { maxDeleteKeys?: number; maxValueBytes?: number } = {}) {
	const maxDeleteKeys = options.maxDeleteKeys ?? DO_MAX_DELETE_KEYS;
	const maxValueBytes = options.maxValueBytes ?? DO_MAX_VALUE_BYTES;
	const encoder = new TextEncoder();
	const values = new Map<string, unknown>();
	const alarms: number[] = [];

	function assertValueSize(key: string, entry: unknown) {
		const encoded = JSON.stringify(entry) ?? '';
		const bytes = encoder.encode(encoded).byteLength;
		if (bytes > maxValueBytes) {
			throw new Error(`DO storage value for "${key}" exceeds ${maxValueBytes} bytes (${bytes})`);
		}
	}

	const storage = {
		get: async (key: string | string[]) =>
			Array.isArray(key)
				? new Map(key.filter((one) => values.has(one)).map((one) => [one, values.get(one)]))
				: values.get(key),
		put: async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
			if (typeof keyOrEntries === 'string') {
				assertValueSize(keyOrEntries, value);
				values.set(keyOrEntries, value);
				return;
			}
			for (const [key, entry] of Object.entries(keyOrEntries)) assertValueSize(key, entry);
			for (const [key, entry] of Object.entries(keyOrEntries)) values.set(key, entry);
		},
		delete: async (key: string | string[]) => {
			if (Array.isArray(key)) {
				if (key.length > maxDeleteKeys) {
					throw new Error(`DO storage delete() exceeds ${maxDeleteKeys} keys (${key.length})`);
				}
				for (const one of key) values.delete(one);
				return;
			}
			values.delete(key);
		},
		deleteAll: async () => {
			values.clear();
		},
		getAlarm: async () => alarms.at(-1) ?? null,
		setAlarm: async (at: number) => {
			alarms.push(at);
		},
		deleteAlarm: async () => {
			alarms.length = 0;
		}
	};

	// SAFETY: HandleRoom reaches only the members above; the rest of DurableObjectStorage is unused.
	return { storage, values, armed: () => alarms.at(-1) ?? null } as unknown as {
		storage: DurableObjectStorage;
		values: Map<string, unknown>;
		armed: () => number | null;
	};
}

/**
 * The slice of `DurableObjectNamespace` the bridge uses — `idFromName` + `get().nudge()` — with the
 * handle standing in for the opaque id, so what was nudged is assertable. Optionally broken, to
 * prove the nudge is best-effort.
 */
export function fakeRooms(options: { fail?: boolean; failDeliver?: boolean } = {}): {
	binding: DurableObjectNamespace<HandleRoom>;
	nudged: string[];
	reset: string[];
	delivered: InboundMessage[];
	setDeliver: (handler: (body: InboundMessage) => Promise<Outcome>) => void;
} {
	const nudged: string[] = [];
	const reset: string[] = [];
	const delivered: InboundMessage[] = [];
	let deliverHandler: ((body: InboundMessage) => Promise<Outcome>) | null = null;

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
			deliverInbound: async (body: InboundMessage): Promise<Outcome> => {
				if (options.fail || options.failDeliver) throw new Error('room unavailable');
				delivered.push(body);
				if (deliverHandler) return deliverHandler(body);
				return 'ack';
			},
			fetch: async () => new Response('Not found', { status: 404 })
		})
	} as unknown as DurableObjectNamespace<HandleRoom>;

	return {
		binding,
		nudged,
		reset,
		delivered,
		setDeliver(handler) {
			deliverHandler = handler;
		}
	};
}
