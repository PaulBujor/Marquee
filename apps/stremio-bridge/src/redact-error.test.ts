import { describe, expect, it } from 'vitest';
import { afterRun, redactError, statusFrom } from './pass-schedule';

const counts = { applied: 0, conflicted: 0, skipped: 0 };

describe('redactError', () => {
	it('leaves an ordinary message alone', () => {
		expect(redactError('stremio: 5992 Sync disabled')).toBe('stremio: 5992 Sync disabled');
		expect(redactError('Marquee answered 503')).toBe('Marquee answered 503');
	});

	it('removes a URL, because a query string can carry a token', () => {
		expect(redactError('fetch failed for https://api.strem.io/api/x?authKey=abc')).toBe(
			'fetch failed for [url]'
		);
	});

	it('removes a scheme credential', () => {
		expect(redactError('rejected: Bearer mqr_secret_value')).toBe('rejected: [credential]');
	});

	it('caps the length', () => {
		expect(redactError('x'.repeat(500))?.length).toBe(200);
	});

	it('keeps null as null — no error is not an empty error', () => {
		expect(redactError(null)).toBeNull();
	});
});

describe('the status route cannot serve what this redacts', () => {
	const ranAt = '2026-12-01T20:00:00.000Z';

	it('redacts on the way in', () => {
		const status = afterRun(
			statusFrom(null),
			ranAt,
			'GET https://api.strem.io/api/x?authKey=leak failed',
			counts
		);

		expect(status.lastError).toBe('GET [url] failed');
	});

	// A room that stored a raw error before the rule existed must stop serving it.
	it('redacts on the way out of storage too', () => {
		const status = statusFrom({
			version: 1,
			lastError: 'boom at https://api.strem.io/api/y?authKey=leak',
			consecutiveFailures: 1
		});

		expect(status.lastError).not.toContain('authKey');
		expect(status.lastError).toBe('boom at [url]');
	});
});
