/** The settings categories, in menu order. Each is a real route under `/settings`, so a category
 *  is linkable and back/forward works; the index only lists them. */
export const SETTINGS_SECTIONS = [
	{
		slug: 'account',
		href: '/settings/account',
		title: 'Account',
		description: 'Your email address, sign-in and account deletion.'
	},
	{
		slug: 'security',
		href: '/settings/security',
		title: 'Security',
		description: 'Passkeys and API tokens.'
	},
	{
		slug: 'integrations',
		href: '/settings/integrations',
		title: 'Integrations',
		description: 'Connect Stremio and external services.'
	},
	{
		slug: 'data',
		href: '/settings/data',
		title: 'Data & sync',
		description: 'Export, import, offline cache, diagnostics and time travel.'
	},
	{
		slug: 'notifications',
		href: '/settings/notifications',
		title: 'Notifications',
		description: 'Release alerts for the titles you track.'
	},
	{
		slug: 'appearance',
		href: '/settings/appearance',
		title: 'Appearance',
		description: 'Light, dark or follow your system.'
	}
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export type SettingsSectionId = SettingsSection['slug'];

/** The section a category page renders. Every id in the registry is present, so this is total. */
export function settingsSection(slug: SettingsSectionId): SettingsSection {
	const section = SETTINGS_SECTIONS.find((candidate) => candidate.slug === slug);
	if (!section) throw new Error(`Unknown settings section: ${slug}`);
	return section;
}

/** The device-local state the index can summarise without a request. */
export interface SettingsSummaryState {
	email: string;
	notificationsSubscribed: boolean;
}

/** A one-line summary for rows whose state is already on the device; null means no summary. */
export function sectionSummary(
	slug: SettingsSectionId,
	state: SettingsSummaryState
): string | null {
	switch (slug) {
		case 'account':
			return `Signed in as ${state.email}`;
		case 'notifications':
			return state.notificationsSubscribed ? 'On for this device' : 'Off for this device';
		default:
			return null;
	}
}
