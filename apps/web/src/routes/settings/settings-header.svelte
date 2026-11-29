<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import PageHeader from '#lib/components/page-header.svelte';
	import BackButton from '#lib/components/back-button.svelte';

	let {
		title,
		description,
		back = true
	}: { title: string; description?: string; back?: boolean } = $props();

	let heading = $state<HTMLHeadingElement | null>(null);

	// Move focus to the page heading so a client-side arrival announces the new page.
	onMount(() => heading?.focus());
</script>

<PageHeader>
	<div class="flex min-h-10 items-center gap-3">
		{#if back}
			<BackButton label="Back to settings" fallback={resolve('/settings')} />
		{/if}
		<div class="min-w-0">
			<h1 bind:this={heading} tabindex="-1" class="font-serif text-xl font-semibold">
				{title}
			</h1>
			{#if description}
				<p class="text-sm text-muted-foreground">{description}</p>
			{/if}
		</div>
	</div>
</PageHeader>
