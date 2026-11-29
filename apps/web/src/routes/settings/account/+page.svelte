<script lang="ts">
	import { settingsSection } from '#lib/settings/sections.js';
	import SettingsHeader from '../settings-header.svelte';
	import AccountCard from './account-card.svelte';
	import DeleteAccountCard from './delete-account-card.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	const section = settingsSection('account');
</script>

<svelte:head>
	<title>{section.title} · Marquee</title>
</svelte:head>

<SettingsHeader title={section.title} description={section.description} />

<main
	class="mx-auto grid w-full max-w-3xl grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4 px-5 pt-3 pb-tab-bar"
>
	<AccountCard user={data.user} codeTtlMinutes={data.codeTtlMinutes} {form} />
	<DeleteAccountCard userEmail={data.user.email} {form} />
</main>
