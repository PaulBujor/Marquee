// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
import type { createDb } from '#lib/server/db/index.js';
import type { Session, User } from '#lib/server/db/schema.js';

declare global {
	// App-consumed env vars/secrets, declared explicitly so they're typed even
	// where `wrangler types` can't see them (e.g. CI, which has no `.dev.vars`).
	// Merges with the wrangler-generated `Env` — keep these `string` to match it.
	interface Env {
		TMDB_API_KEY: string;
		CRON_SECRET: string;
		RESEND_API_KEY: string;
		VAPID_PUBLIC_KEY: string;
		VAPID_PRIVATE_KEY: string;
		SMTP_HOST: string;
		SMTP_PORT: string;
		EMAIL_FROM: string;
		// Set to '1' to withdraw the public share pages without a rollback (see `share/public.ts`).
		SHARE_PUBLIC_DISABLED?: string;
		// Set only on Worker Previews, to keep them out of search results.
		PREVIEW_NOINDEX?: string;
		PREVIEW_COOKIE_DOMAIN?: string;
		// Base URL of the deployed Stremio bridge Worker (defaults to production custom domain).
		STREMIO_BRIDGE_URL?: string;
	}

	namespace App {
		// interface Error {}
		interface Locals {
			// Only set when the Worker's bindings exist; absent during prerender/build. Server load
			// functions must guard: `if (!locals.db) error(503)`.
			db?: ReturnType<typeof createDb>;
			// The authenticated user, or null. Set by the `authentication` hook on every
			// request from the session cookie.
			user: User | null;
			// The validated session row, or null. Same hook; carries `createdAt` (the sign-in time),
			// which is what passkey enrolment gates on.
			session: Session | null;
		}
		// interface PageData {}
		// interface PageState {}
	}
}

export {};
