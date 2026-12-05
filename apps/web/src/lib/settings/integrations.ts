export const DEFAULT_STREMIO_BRIDGE_URL = 'https://stremio.marquee.paulbujor.net';

/** Validates and normalizes the configured Stremio bridge URL, falling back to production. */
export function resolveStremioBridgeUrl(raw?: string | null): string {
	const trimmed = raw?.trim();
	if (!trimmed) return DEFAULT_STREMIO_BRIDGE_URL;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return DEFAULT_STREMIO_BRIDGE_URL;
		}
		return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
	} catch {
		return DEFAULT_STREMIO_BRIDGE_URL;
	}
}

/** Builds the bridge `/configure` entrypoint URL (never carries credentials in the URL). */
export function stremioConfigureUrl(bridgeUrl: string): string {
	return `${resolveStremioBridgeUrl(bridgeUrl)}/configure`;
}
