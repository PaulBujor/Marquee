import { env, waitUntil } from '#lib/server/bindings.js';
import { fail, redirect } from '@sveltejs/kit';
import { and, eq, sql } from 'drizzle-orm';
import {
	deleteAccount,
	deleteSessionCookie,
	normalizeEmail,
	requestEmailChange,
	sessionCookieDomain,
	SESSION_COOKIE,
	verifyEmailChange
} from '#lib/server/auth/index.js';
import { DELETE_REFUSALS } from '#lib/server/auth/deletion.js';
import { users } from '#lib/server/db/schema.js';
import { recentSignInFailure } from '#lib/server/auth/passkey.js';
import { codeField } from '#lib/validation/index.js';
import { createEmailSender } from '#lib/server/email/index.js';
import {
	renderAccountDeletedEmail,
	renderEmailChangedNotice
} from '#lib/server/email/templates.js';
import type { Actions } from './$types';

const SERVICE_UNAVAILABLE = 'Service unavailable.';

// No load here: `+page.ts` is universal so settings opens offline; only these actions need the server.

function verifyErrorMessage(reason: 'invalid' | 'expired' | 'too_many_attempts' | 'taken'): string {
	switch (reason) {
		case 'expired':
			return 'That code has expired — start over to get a new one.';
		case 'too_many_attempts':
			return 'Too many attempts — start over to get a new code.';
		case 'taken':
			return 'That email address is no longer available.';
		default:
			return 'Incorrect code. Try again.';
	}
}

export const actions: Actions = {
	requestEmailChange: async ({ request, locals, getClientAddress }) => {
		if (!locals.db) return fail(503, { message: SERVICE_UNAVAILABLE });
		if (!locals.user) return fail(401, { message: SERVICE_UNAVAILABLE });

		// The new address is proved by its own code; this gate is about the account holder being present.
		const denied = recentSignInFailure(locals);
		if (denied) return denied;

		const data = await request.formData();
		const newEmail = String(data.get('newEmail') ?? '');

		const sender = createEmailSender(env);
		let result;
		try {
			result = await requestEmailChange({
				db: locals.db,
				user: locals.user,
				newEmail,
				sender,
				ip: getClientAddress()
			});
		} catch (err) {
			console.error('email-change request failed:', err);
			return fail(502, {
				newEmail,
				message: "We couldn't send the code right now. Please try again shortly."
			});
		}

		switch (result.kind) {
			case 'sent':
				return { step: 'code' as const, newEmail: normalizeEmail(newEmail) };
			case 'unchanged':
				return fail(400, { newEmail, message: "That's already your email address." });
			case 'taken':
				return fail(400, { newEmail, message: 'That email address is already in use.' });
			case 'rate_limited':
				return fail(429, {
					newEmail,
					message: 'Too many requests — try again in a little while.'
				});
			default:
				return fail(400, { newEmail, message: 'Enter a valid email address.' });
		}
	},

	verifyEmailChange: async ({ request, locals, cookies }) => {
		if (!locals.db) return fail(503, { message: SERVICE_UNAVAILABLE });
		if (!locals.user) return fail(401, { message: SERVICE_UNAVAILABLE });

		const denied = recentSignInFailure(locals);
		if (denied) return denied;

		const data = await request.formData();
		const newEmail = String(data.get('newEmail') ?? '');
		const code = String(data.get('code') ?? '').trim();
		if (!codeField.safeParse(code).success) {
			return fail(400, { step: 'code' as const, newEmail, codeError: 'Enter the 6-digit code.' });
		}

		let result;
		try {
			result = await verifyEmailChange({
				db: locals.db,
				user: locals.user,
				code,
				// Keep this device signed in; every other session is dropped.
				keepSessionToken: cookies.get(SESSION_COOKIE) ?? null
			});
		} catch (err) {
			console.error('email-change verification failed:', err);
			return fail(502, { step: 'code' as const, newEmail, codeError: SERVICE_UNAVAILABLE });
		}

		if (result.ok) {
			// Tell the address that just lost the account; best-effort, since the change is already committed.
			if (env.RESEND_API_KEY || env.SMTP_HOST) {
				try {
					const sender = createEmailSender(env);
					waitUntil(
						sender
							.send({
								to: result.previousEmail,
								subject: 'Your Marquee email was changed',
								html: renderEmailChangedNotice(result.newEmail)
							})
							.catch((err) => console.error('email-change notice failed:', err))
					);
				} catch (err) {
					console.error('email-change notice setup failed:', err);
				}
			}
			return { step: 'done' as const, newEmail: result.newEmail };
		}
		return fail(400, {
			step: 'code' as const,
			newEmail,
			codeError: verifyErrorMessage(result.reason)
		});
	},

	deleteAccount: async ({ request, locals, cookies, url }) => {
		if (!locals.db) return fail(503, { message: SERVICE_UNAVAILABLE });
		if (!locals.user) return fail(401, { message: SERVICE_UNAVAILABLE });

		// Irreversible, so it needs the same fresh sign-in as a credential change.
		const denied = recentSignInFailure(locals);
		if (denied) return denied;

		const data = await request.formData();
		const confirm = normalizeEmail(String(data.get('confirmEmail') ?? ''));
		if (confirm !== locals.user.email) {
			return fail(400, { deleteError: 'That email does not match this account.' });
		}

		if (locals.user.role === 'admin') {
			const [row] = await locals.db
				.select({ admins: sql<number>`count(*)` })
				.from(users)
				.where(and(eq(users.role, 'admin'), eq(users.status, 'enabled')));
			if (Number(row?.admins ?? 0) <= 1) {
				return fail(400, { deleteError: DELETE_REFUSALS['last-admin'] });
			}
		}

		const email = locals.user.email;
		await deleteAccount(locals.db, locals.user);
		deleteSessionCookie(cookies, sessionCookieDomain(url.hostname, env));

		// Best-effort: a mail failure can't undo a committed deletion, and `waitUntil` keeps it off the redirect.
		if (env.RESEND_API_KEY || env.SMTP_HOST) {
			try {
				const sender = createEmailSender(env);
				waitUntil(
					sender
						.send({
							to: email,
							subject: 'Your Marquee account has been deleted',
							html: renderAccountDeletedEmail()
						})
						.catch((err) => console.error('account-deletion email failed:', err))
				);
			} catch (err) {
				console.error('account-deletion email setup failed:', err);
			}
		}

		redirect(303, '/login');
	}
};
