export type IntegrationStatus = 'ok' | 'error' | 'auth_failed';
export type IntegrationDirection = 'in' | 'out';
export type IntegrationAction =
	'added' | 'watched' | 'unwatched' | 'removed' | 'created' | 'updated' | 'conflict';

export interface IntegrationCounts {
	applied: number;
	created: number;
	conflicted: number;
	skipped: number;
}

export interface IntegrationConflict {
	id: string;
	reason: string;
}

export interface IntegrationInstanceDTO {
	id: string;
	provider: string;
	instanceId: string;
	apiTokenId: string | null;
	tokenLabel: string | null;
	tokenRevokedAt: number | null;
	status: IntegrationStatus;
	lastProbeAt: number | null;
	lastRunAt: number | null;
	lastAppliedAt: number | null;
	lastCounts: IntegrationCounts | null;
	lastError: string | null;
	conflicts: IntegrationConflict[];
	syncRequestedAt: number | null;
	createdAt: number | null;
	updatedAt: number;
}

export interface IntegrationActivityDTO {
	id: string;
	direction: IntegrationDirection;
	action: IntegrationAction;
	provider: string;
	instanceId: string | null;
	tokenLabel: string | null;
	mediaId: string | null;
	externalId: string | null;
	title: string | null;
	mediaType: 'movie' | 'show' | null;
	tmdbId: number | null;
	detail: string | null;
	occurredAt: number;
}

export interface IntegrationActivityPagination {
	page: number;
	pageSize: number;
	total: number;
	totalPages: number;
}

export interface IntegrationsOverviewDTO {
	instances: IntegrationInstanceDTO[];
	duplicateProviders: string[];
	activity: IntegrationActivityDTO[];
	pagination: IntegrationActivityPagination;
}

export type ActivityFilter = 'all' | 'in' | 'out' | 'conflict';

export function formatProviderName(provider: string): string {
	switch (provider.toLowerCase()) {
		case 'stremio':
			return 'Stremio';
		case 'api':
			return 'API';
		default:
			return provider.charAt(0).toUpperCase() + provider.slice(1);
	}
}

export function formatDateTime(timestamp: number | null): string {
	if (timestamp === null) return 'Unknown';
	return new Intl.DateTimeFormat(undefined, {
		dateStyle: 'medium',
		timeStyle: 'short'
	}).format(new Date(timestamp));
}

export function formatRelativeTime(timestamp: number | null): string {
	if (timestamp === null) return 'Never';
	const diffMs = timestamp - Date.now();
	const absSec = Math.round(Math.abs(diffMs) / 1000);
	const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

	if (absSec < 45) return 'Just now';
	const absMin = Math.round(absSec / 60);
	if (absMin < 60) return rtf.format(Math.sign(diffMs) * absMin, 'minute');
	const absHour = Math.round(absMin / 60);
	if (absHour < 24) return rtf.format(Math.sign(diffMs) * absHour, 'hour');
	const absDay = Math.round(absHour / 24);
	if (absDay < 30) return rtf.format(Math.sign(diffMs) * absDay, 'day');
	return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(timestamp));
}

export function formatActionLabel(action: IntegrationAction): string {
	switch (action) {
		case 'added':
			return 'Added';
		case 'watched':
			return 'Watched';
		case 'unwatched':
			return 'Unwatched';
		case 'removed':
			return 'Removed';
		case 'created':
			return 'Created';
		case 'updated':
			return 'Updated';
		case 'conflict':
			return 'Conflict';
	}
}
