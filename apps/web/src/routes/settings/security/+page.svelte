<script lang="ts">
	import { settingsSection } from '#lib/settings/sections.js';
	import SettingsHeader from '../settings-header.svelte';
	import PasskeyCard from '../passkey-card.svelte';
	import ApiTokensCard from '../api-tokens-card.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const section = settingsSection('security');
</script>

<svelte:head>
	<title>{section.title} · Marquee</title>
</svelte:head>

<SettingsHeader title={section.title} description={section.description} />

<main
	class="mx-auto grid w-full max-w-3xl grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4 px-5 pt-3 pb-tab-bar"
>
	<PasskeyCard email={data.user.email} />
	<ApiTokensCard email={data.user.email} />
</main>
