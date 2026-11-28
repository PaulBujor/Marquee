<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import SettingsHeader from './settings-header.svelte';
	import AdminCard from './admin-card.svelte';
	import CreditsCard from './credits-card.svelte';
	import { SETTINGS_SECTIONS, sectionSummary } from '#lib/settings/sections.js';
	import { notifications } from '#lib/state/notifications.svelte.js';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	let online = $state(true);
	onMount(() => {
		online = navigator.onLine;
	});

	const summaryState = $derived({
		email: data.user.email,
		notificationsSubscribed: notifications.subscribed
	});
</script>

<svelte:window ononline={() => (online = true)} onoffline={() => (online = false)} />

<svelte:head>
	<title>Settings · Marquee</title>
</svelte:head>

<SettingsHeader title="Settings" back={false} />

<main class="mx-auto w-full max-w-3xl px-5 pt-3 pb-tab-bar">
	<nav aria-label="Settings">
		<ul class="flex flex-col gap-2">
			{#each SETTINGS_SECTIONS as section (section.slug)}
				{@const summary = sectionSummary(section.slug, summaryState)}
				<li>
					<a
						href={resolve(section.href)}
						class="flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 text-card-foreground transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
					>
						<span class="min-w-0 flex-1">
							<span class="block text-sm font-medium">{section.title}</span>
							<span class="block text-sm text-muted-foreground">{section.description}</span>
							{#if summary}
								<span class="block text-xs text-muted-foreground">{summary}</span>
							{/if}
						</span>
						<ChevronRightIcon class="size-4 shrink-0 text-muted-foreground" />
					</a>
				</li>
			{/each}
		</ul>
	</nav>

	{#if data.isAdmin && online}
		<div class="mt-4">
			<AdminCard />
		</div>
	{/if}

	<div class="mt-4">
		<CreditsCard />
	</div>
</main>
