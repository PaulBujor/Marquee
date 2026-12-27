/**
 * The wire format is shared: Stremio's own client writes and reads these fields, so a codec that only
 * round-trips against itself proves nothing. `stremio-watched-bitfield` is kept as a devDependency as
 * the reference implementation and every shape is checked in **both** directions — it reads what we
 * write, and we read what it writes.
 *
 * It is a devDependency rather than a dependency because its browser entry touches `window` and so
 * cannot be bundled for Workers. Node resolves its `main` entry instead, which is exactly why the
 * library's own tests passed while the Worker failed to start.
 */
import pako from 'pako';
import library from 'stremio-watched-bitfield';
import { describe, expect, it } from 'vitest';
import { decode, encode, headerOf } from './watched-field';

/** A series catalogue: ids carry `:`, so the header has to be parsed from the end. */
const universe = (count: number): string[] =>
	Array.from({ length: count }, (_, index) => `tt0133093:1:${index + 1}`);

/** The library's own read, as the reference for what a field means. */
function libraryRead(field: string, keys: string[]): string[] {
	const bits = library.constructAndResize(field, keys);
	return keys.filter((key) => bits.getVideo(key));
}

function libraryWrite(keys: string[], watched: string[]): string {
	const set = new Set(watched);
	return library
		.constructFromArray(
			keys.map((key) => set.has(key)),
			keys
		)
		.serialize();
}

/** The selections every universe size is checked with: no bit, each edge, the middle, all of them. */
function selections(keys: string[]): Record<string, string[]> {
	if (keys.length === 0) return { empty: [] };

	const last = keys.length - 1;
	return {
		none: [],
		first: [keys[0]],
		middle: [keys[last >> 1]],
		last: [keys[last]],
		all: keys
	};
}

describe('byte-crossing both ways with the reference implementation', () => {
	for (const count of [0, 1, 8, 9, 16, 64]) {
		for (const [name, watched] of Object.entries(selections(universe(count)))) {
			const keys = universe(count);

			it(`reads a ${count}-video field holding "${name}"`, () => {
				// A field over no videos still names the universe it covered, but there is no last video to
				// line up with, so nothing is readable against it.
				if (count === 0) {
					expect(decode(libraryWrite(keys, watched), keys)).toBeNull();
					return;
				}

				expect(decode(libraryWrite(keys, watched), keys)).toEqual(watched);
			});

			it(`writes a ${count}-video field holding "${name}" the library reads back`, () => {
				const field = encode(keys, watched);
				if (count === 0) {
					expect(field).toBe('');
					return;
				}

				expect(libraryRead(field, keys)).toEqual(watched);
			});
		}
	}
});

describe('the orderings a field cannot be read against', () => {
	it('shifts the bits right when the ordering gained videos at the front (matching stremio-core)', () => {
		const keys = universe(8);
		const prepended = ['tt0133093:0:1', 'tt0133093:0:2', ...keys];
		const field = libraryWrite(keys, [keys[0], keys[2]]);

		// Rust stremio-core shifts in both directions using the signed anchor offset; the legacy JS
		// `stremio-watched-bitfield` package returns [] here instead.
		expect(decode(field, prepended)).toEqual([keys[0], keys[2]]);
		expect(libraryRead(field, prepended)).toEqual([]);
	});

	it('decodes valid all-zero bitfields as unwatched regardless of anchor or header length', () => {
		const zeroByte = btoa(String.fromCharCode(...pako.deflate(new Uint8Array([0]))));
		expect(decode(`undefined:1:${zeroByte}`, universe(4))).toEqual([]);
		expect(decode(`tt0133093:9:9:8:${zeroByte}`, universe(4))).toEqual([]);
	});

	it('refuses a non-zero field written over a longer universe than the caller has', () => {
		const field = libraryWrite(universe(16), [universe(16)[0]]);

		expect(decode(field, universe(8))).toBeNull();
	});

	it('refuses a non-zero field whose last video is not in the ordering', () => {
		const field = libraryWrite(universe(4), [universe(4)[0]]);

		expect(
			decode(
				field,
				universe(4).map((key) => `${key}:x`)
			)
		).toBeNull();
	});

	it('shifts the bits when the ordering lost videos off the front', () => {
		// The field covered three videos and stopped at `C`; the caller's list starts at `C`, so the
		// bits start two positions along. The reference shifts them, so this has to as well.
		const keys = universe(3);
		const trimmed = [keys[2], 'tt0133093:1:4', 'tt0133093:1:5'];
		const field = libraryWrite(keys, [keys[2]]);

		expect(decode(field, trimmed)).toEqual([keys[2]]);
		expect(libraryRead(field, trimmed)).toEqual([keys[2]]);
	});
});

describe('the field envelope', () => {
	it('reads an empty field as nothing watched, not as unknown', () => {
		expect(decode('', universe(4))).toEqual([]);
	});

	it('refuses a field that is not one', () => {
		for (const field of [
			'garbage',
			'tt0133093:1',
			'tt0133093:notanumber:eJxjAAAAAQAB',
			'tt0133093:1:1:4:not-base-64!',
			'tt0133093:1:1:4:AAAA'
		]) {
			expect(decode(field, universe(4))).toBeNull();
		}
	});

	it('splits the header from the end, so a video id may contain colons', () => {
		expect(headerOf('tt0133093:1:1:9:eJxjAAAAAQAB')).toEqual({
			lastId: 'tt0133093:1:1',
			length: 9
		});
		expect(headerOf('tt0133093:1')).toBeNull();
	});

	it('rejects empty, negative, hex, or zero lengths in headerOf', () => {
		for (const bad of ['tt1::abc', 'tt1:-1:abc', 'tt1:0x4:abc', 'tt1:0:abc']) {
			expect(headerOf(bad)).toBeNull();
		}
	});

	it('rejects truncated deflate output instead of reading bits as unwatched', () => {
		// Header claims 16 videos (needs 2 bytes), deflate stream only produces 1 byte.
		const oneByte = btoa(String.fromCharCode(...pako.deflate(new Uint8Array([0xff]))));
		expect(decode(`tt0133093:1:1:16:${oneByte}`, universe(16))).toBeNull();
	});

	it('rejects decompression-bomb payloads exceeding expected bitfield size', () => {
		const huge = new Uint8Array(64_000);
		const bomb = btoa(String.fromCharCode(...pako.deflate(huge)));
		expect(decode(`tt0133093:1:1:1:${bomb}`, universe(4))).toBeNull();
	});

	it('returns empty string for encode([], []) instead of undefined:0:...', () => {
		expect(encode([], [])).toBe('');
	});
});
