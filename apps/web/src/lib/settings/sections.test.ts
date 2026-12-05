import { describe, expect, it } from 'vitest';
import { SETTINGS_SECTIONS, sectionSummary, settingsSection } from './sections.js';

describe('settings sections', () => {
	it('gives each section a unique slug', () => {
		const slugs = SETTINGS_SECTIONS.map((section) => section.slug);
		expect(new Set(slugs).size).toBe(slugs.length);
	});

	it('links each section to its own settings route', () => {
		for (const section of SETTINGS_SECTIONS) {
			expect(section.href).toBe(`/settings/${section.slug}`);
		}
	});

	it('names and describes every section', () => {
		for (const section of SETTINGS_SECTIONS) {
			expect(section.title.trim()).not.toBe('');
			expect(section.description.trim()).not.toBe('');
		}
	});

	it('finds a section by slug', () => {
		expect(settingsSection('account')).toBe(SETTINGS_SECTIONS[0]);
	});

	it('summarises the device-local state for the account and notifications rows', () => {
		const state = { email: 'reader@example.com', notificationsSubscribed: true };
		expect(sectionSummary('account', state)).toBe('Signed in as reader@example.com');
		expect(sectionSummary('notifications', state)).toBe('On for this device');
		expect(sectionSummary('notifications', { ...state, notificationsSubscribed: false })).toBe(
			'Off for this device'
		);
	});

	it('summarises nothing for rows whose state needs a request', () => {
		const state = { email: 'reader@example.com', notificationsSubscribed: false };
		expect(sectionSummary('security', state)).toBeNull();
		expect(sectionSummary('integrations', state)).toBeNull();
		expect(sectionSummary('data', state)).toBeNull();
		expect(sectionSummary('appearance', state)).toBeNull();
	});
});
