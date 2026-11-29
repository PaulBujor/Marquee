import { redirect } from '@sveltejs/kit';
import { EMAIL_CHANGE_TTL_MINUTES } from '#lib/email-change.js';

/** The slice of the session user the settings cards read. */
export interface SettingsUser {
	id: string;
	email: string;
}

export interface SettingsLoadData {
	user: SettingsUser;
	codeTtlMinutes: number;
}

/** Universal load for every settings page: the signed-in user and the email-change code TTL.
 *  Universal so a category opens offline; the actions stay in the route's `+page.server.ts`. */
export async function loadSettings({
	parent
}: {
	parent: () => Promise<{ user: SettingsUser | null }>;
}): Promise<SettingsLoadData> {
	const { user } = await parent();
	if (!user) redirect(303, '/login');
	return { user, codeTtlMinutes: EMAIL_CHANGE_TTL_MINUTES };
}
