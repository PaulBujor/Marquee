/**
 * Stremio's `state.watched` field, read and written here rather than by `stremio-watched-bitfield`:
 * that package's browser entry `require`s `atob`, whose build touches `window` at module scope, so it
 * cannot be bundled for Workers at all. The wire format below is the whole of what it did.
 *
 * A field is `{lastVideoId}:{length}:{bits}` — the video its universe stopped at, how many videos that
 * universe held, then one bit per position, deflated and base64'd. Keys are positional: bit `i`
 * belongs to `keys[i]`, so the ordering handed in is what gives a field its meaning.
 */
import pako from 'pako';

/** The universe a field declares: the video its bits stopped at, and how many it covered. */
export interface WatchedFieldHeader {
	lastId: string;
	length: number;
}

/** The universe `field` declares, or `null` when it is not `{lastVideoId}:{length}:{bits}`. */
export function headerOf(field: string): WatchedFieldHeader | null {
	// The last video id may itself contain `:`, so the two header fields are popped off the end.
	const parts = field.split(':');
	if (parts.length < 3) return null;

	const rawLength = parts[parts.length - 2];
	if (rawLength === undefined || !/^\d+$/.test(rawLength)) return null;

	const length = Number(rawLength);
	if (!Number.isSafeInteger(length) || length < 1) return null;

	return { lastId: parts.slice(0, -2).join(':'), length };
}

/** The bits `field` holds, laid over `keys` — or `null` when it cannot be read against them. */
export function decode(field: string, keys: string[]): string[] | null {
	// An item never played carries no field at all: nothing watched, rather than unknown.
	if (field === '') return [];

	const header = headerOf(field);
	if (!header) return null;

	// A field over a longer universe than we have would drop bits we cannot see; an unknown last video
	// means our ordering is not the one it was written against.
	if (header.length > keys.length) return null;

	const lastIndex = keys.indexOf(header.lastId);
	// The video sits further along our ordering than its own length allows — videos were prepended, so
	// every bit would land on the wrong one. The library this replaces answered a blank set here, which
	// read as "nothing watched" and got written back over the user's history.
	if (lastIndex < 0 || lastIndex > header.length - 1) return null;

	const expectedBytes = Math.ceil(header.length / 8);
	const maxInflated = expectedBytes + 64;
	let bytes: Uint8Array;
	try {
		const compressed = base64ToBytes(field.slice(field.lastIndexOf(':') + 1));
		const inflator = new pako.Inflate({ chunkSize: Math.min(16_384, maxInflated + 1) });
		const chunks: Uint8Array[] = [];
		let totalBytes = 0;
		inflator.onData = (chunk: Uint8Array) => {
			totalBytes += chunk.length;
			if (totalBytes > maxInflated) throw new Error('watched field exceeds expected size');
			chunks.push(chunk.slice());
		};
		inflator.push(compressed, true);
		if (inflator.err !== 0) return null;
		bytes = concatChunks(chunks, totalBytes);
	} catch {
		return null;
	}

	if (bytes.length < expectedBytes) return null;

	// The field covered videos before the ones we still hold, so its bits start further along.
	const offset = header.length - 1 - lastIndex;
	const watched: string[] = [];
	for (let index = offset; index < header.length; index += 1) {
		if (((bytes[index >> 3] ?? 0) & (1 << (index & 7))) !== 0) watched.push(keys[index - offset]);
	}

	return watched;
}

/** `keys` and `watched`, packed into the field Stremio stores for this title. */
export function encode(keys: string[], watched: Iterable<string>): string {
	if (keys.length === 0) return '';

	const set = new Set(watched);
	const bytes = new Uint8Array(Math.ceil(keys.length / 8));
	keys.forEach((key, index) => {
		if (set.has(key)) bytes[index >> 3] |= 1 << (index & 7);
	});

	return `${keys[keys.length - 1]}:${keys.length}:${bytesToBase64(pako.deflate(bytes))}`;
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
	if (chunks.length === 1) return chunks[0] as Uint8Array;
	const out = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
	return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}
