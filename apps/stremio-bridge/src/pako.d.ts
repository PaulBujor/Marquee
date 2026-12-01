// `pako` v1 ships no types; only the surface `watched-field.ts` calls is declared.
declare module 'pako' {
	const pako: {
		deflate(data: Uint8Array): Uint8Array;
		inflate(data: Uint8Array): Uint8Array;
	};
	export default pako;
}
