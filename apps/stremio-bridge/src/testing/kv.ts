export interface MemoryKvOptions {
	onOp?: (op: 'get' | 'put' | 'delete', key: string) => void;
	/** One-shot stale value returned on the next read of a matching key before normal reads resume. */
	staleReadOnce?: Record<string, string | null>;
}

/** The slice of `KVNamespace` the bridge uses, over a Map. */
export function memoryKv(
	initial: Record<string, string> = {},
	options: MemoryKvOptions = {}
): KVNamespace {
	const store = new Map(Object.entries(initial));

	// SAFETY: the bridge only calls get(key), get(key, 'json'), put(key, value) and delete(key) —
	// the four members implemented below. The rest of KVNamespace is never reached from src/.
	return {
		get: async (key: string, type?: string) => {
			options.onOp?.('get', key);
			let value: string | null;
			if (options.staleReadOnce && Object.hasOwn(options.staleReadOnce, key)) {
				value = options.staleReadOnce[key] ?? null;
				delete options.staleReadOnce[key];
			} else {
				value = store.get(key) ?? null;
			}
			return value !== null && type === 'json' ? JSON.parse(value) : value;
		},
		put: async (key: string, value: string) => {
			options.onOp?.('put', key);
			store.set(key, value);
		},
		delete: async (key: string) => {
			options.onOp?.('delete', key);
			store.delete(key);
		}
	} as unknown as KVNamespace;
}
