import { loadSettings, type SettingsLoadData } from '#lib/settings/load.js';
import type { PageLoad } from './$types';

export const load: PageLoad<SettingsLoadData> = loadSettings;
