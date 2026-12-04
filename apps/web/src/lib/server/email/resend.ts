import { Resend } from 'resend';
import type { EmailSender } from './index';

const RESEND_TIMEOUT_MS = 10_000;

export class ResendSender implements EmailSender {
	private resend: Resend;

	constructor(
		apiKey: string,
		private from: string
	) {
		this.resend = new Resend(apiKey);
	}

	async send(opts: { to: string; subject: string; html: string }): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeoutPromise = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error(`Email send timed out after ${RESEND_TIMEOUT_MS}ms`)),
				RESEND_TIMEOUT_MS
			);
		});
		try {
			const { error } = await Promise.race([
				this.resend.emails.send({
					from: this.from,
					to: [opts.to],
					subject: opts.subject,
					html: opts.html
				}),
				timeoutPromise
			]);
			if (error) {
				throw new Error(`Failed to send email: ${error.message}`);
			}
		} finally {
			clearTimeout(timer);
		}
	}
}
