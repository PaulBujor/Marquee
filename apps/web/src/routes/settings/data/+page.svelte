<script lang="ts">
	import { settingsSection } from '#lib/settings/sections.js';
	import SettingsHeader from '../settings-header.svelte';
	import DataPortabilityCard from '../data-portability-card.svelte';
	import DataCacheCard from '../data-cache-card.svelte';
	import HistoryCard from '../history-card.svelte';
	import DiagnosticsCard from '../diagnostics-card.svelte';

	const section = settingsSection('data');
</script>

<svelte:head>
	<title>{section.title} · Marquee</title>
</svelte:head>

<SettingsHeader title={section.title} description={section.description} />

<main
	class="mx-auto grid w-full max-w-3xl grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4 px-5 pt-3 pb-tab-bar"
>
	<DataPortabilityCard />
	<DataCacheCard />
	<HistoryCard />
	<DiagnosticsCard />
</main>
