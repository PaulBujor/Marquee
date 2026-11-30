<script lang="ts">
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';

	// The bulk-mark buttons are gated on local episode data, which can be missing for good (a cached
	// season TMDB never enumerates for us), so "Loading episodes…" has to expire into an honest label.
	const PENDING_MS = 8000;

	interface Props {
		mediaId: string;
	}
	let { mediaId }: Props = $props();

	let expired = $state(false);

	$effect(() => {
		void mediaId; // a different title starts its own wait
		expired = false;
		const timer = setTimeout(() => (expired = true), PENDING_MS);
		return () => clearTimeout(timer);
	});
</script>

{#if expired}
	No episode data yet — we'll keep trying
{:else}
	<RefreshCwIcon class="size-4 animate-spin" />
	Loading episodes…
{/if}
