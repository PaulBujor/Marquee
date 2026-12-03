// `pako` ships no types; only the surface `watched-field.ts` calls is declared.
declare module 'pako' {
	interface InflateInstance {
		err: number;
		onData: (chunk: Uint8Array) => void;
		push(data: Uint8Array, flush?: boolean): boolean;
		result?: Uint8Array;
	}

	const pako: {
		deflate(data: Uint8Array): Uint8Array;
		inflate(data: Uint8Array): Uint8Array;
		Inflate: new (options?: { chunkSize?: number }) => InflateInstance;
	};
	export default pako;
}
