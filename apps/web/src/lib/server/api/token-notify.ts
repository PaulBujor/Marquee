import { env, waitUntil } from '#lib/server/bindings.js';
import type { User } from '#lib/server/db/schema.js';
import { createEmailSender } from '#lib/server/email/index.js';
import { renderApiTokenCreatedEmail } from '#lib/server/email/templates.js';

/** Out-of-band notice so a stolen session minting a long-lived bearer token cannot go unnoticed. */
export function notifyApiTokenCreated(user: Pick<User, 'email'>, label: string): void {
	if (!user.email || (!env.RESEND_API_KEY && !env.SMTP_HOST)) return;
	try {
		const sender = createEmailSender(env);
		waitUntil(
			sender
				.send({
					to: user.email,
					subject: 'An API token was created for Marquee',
					html: renderApiTokenCreatedEmail(label)
				})
				.catch((err) => console.error('api-token notification failed:', err))
		);
	} catch (err) {
		console.error('api-token notification setup failed:', err);
	}
}
