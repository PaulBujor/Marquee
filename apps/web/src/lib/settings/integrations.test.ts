import { describe, expect, it } from 'vitest';
import {
	DEFAULT_STREMIO_BRIDGE_URL,
	resolveStremioBridgeUrl,
	stremioConfigureUrl
} from './integrations.js';

describe('resolveStremioBridgeUrl', () => {
	it('falls back to the default production bridge URL when unset or blank', () => {
		expect(resolveStremioBridgeUrl()).toBe(DEFAULT_STREMIO_BRIDGE_URL);
		expect(resolveStremioBridgeUrl(null)).toBe(DEFAULT_STREMIO_BRIDGE_URL);
		expect(resolveStremioBridgeUrl('   ')).toBe(DEFAULT_STREMIO_BRIDGE_URL);
	});

	it('accepts valid http/https URLs and strips trailing slashes', () => {
		expect(resolveStremioBridgeUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
		expect(resolveStremioBridgeUrl(' https://preview.stremio.example/v1/// ')).toBe(
			'https://preview.stremio.example/v1'
		);
	});

	it('rejects non-http(s) protocols and malformed URLs', () => {
		expect(resolveStremioBridgeUrl('javascript:alert(1)')).toBe(DEFAULT_STREMIO_BRIDGE_URL);
		expect(resolveStremioBridgeUrl('ftp://stremio.example')).toBe(DEFAULT_STREMIO_BRIDGE_URL);
		expect(resolveStremioBridgeUrl('not a url')).toBe(DEFAULT_STREMIO_BRIDGE_URL);
	});
});

describe('stremioConfigureUrl', () => {
	it('appends /configure to the normalized bridge origin', () => {
		expect(stremioConfigureUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787/configure');
		expect(stremioConfigureUrl('invalid')).toBe(`${DEFAULT_STREMIO_BRIDGE_URL}/configure`);
	});
});
