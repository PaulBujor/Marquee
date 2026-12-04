<script lang="ts">
	import { toast } from 'svelte-sonner';

	import { session } from '#lib/client/session.svelte.js';
	import { loginPathWithRedirect } from '#lib/redirect.js';
	import { navigate } from '#lib/client/navigate.js';

	const TOAST_ID = 'session-expired';

	/** `duration: Infinity` because this is a *state*, not an event; `announced` keeps it to one toast. */
	$effect(() => {
		if (!session.expired) {
			toast.dismiss(TOAST_ID);
			return;
		}
		if (session.announced) return;
		session.announced = true;

		toast.error("You've been signed out", {
			id: TOAST_ID,
			description: 'Your session expired. Sign in again to keep syncing.',
			duration: Infinity,
			action: {
				label: 'Sign in',
				// Carry the current page through sign-in — losing it is what makes an expiry feel like a kick-out.
				onClick: () => {
					const target = loginPathWithRedirect(
						`${window.location.pathname}${window.location.search}`
					);
					navigate(target);
				}
			}
		});
	});
</script>

<!-- State-driven component: no visible surface of its own — the toast API does the rendering. -->
