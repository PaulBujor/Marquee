import { describe, expect, it } from 'vitest';
import { listLibrary, MarqueeError } from './marquee';
import { afterRun, redactError, statusFrom } from './pass-schedule';

const counts = { applied: 0, created: 0, conflicted: 0, skipped: 0 };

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

	it('redacts standalone mqr_/sbr_ tokens and authKey echoes', () => {
		expect(redactError('token mqr_abc123 handle sbr_xyz789')).toBe('token [token] handle [token]');
		expect(redactError('{"authKey":"secret_key_123"}')).toBe('{"authKey":"[credential]"}');
		expect(redactError('bad authKey=secret_key_123')).toBe('bad authKey=[credential]');
	});

	it('caps the length', () => {
		expect(redactError('x'.repeat(500))?.length).toBe(200);
	});

	it('keeps null as null — no error is not an empty error', () => {
		expect(redactError(null)).toBeNull();
	});

	// The status route is where a refusal's diagnostics end up, so the trace id has to survive
	// redaction while the URL and the credential in the same line do not.
	it('keeps a cf-ray while redacting the url and the bearer of one message', async () => {
		const fetcher = {
			fetch: async () =>
				new Response(
					'blocked while fetching https://marquee.internal/api/v1/library for Bearer mqr_secret_value',
					{ status: 403, headers: { 'cf-ray': '9ae3b0f2dae1e3a1-CDG' } }
				)
		} as unknown as Fetcher;

		const error = (await listLibrary({ fetcher, token: 'mqr_secret_value' }).catch(
			(thrown: unknown) => thrown
		)) as MarqueeError;
		const redacted = redactError(error.message);

		expect(redacted).toContain('cf-ray 9ae3b0f2dae1e3a1-CDG');
		expect(redacted).not.toContain('marquee.internal');
		expect(redacted).not.toContain('mqr_secret_value');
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
