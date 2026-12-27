<script lang="ts">
	import { onMount } from 'svelte';
	import { sync } from '#lib/client/sync/engine.svelte.js';
	import { session } from '#lib/client/session.svelte.js';
	import { settingsSection } from '#lib/settings/sections.js';
	import SettingsHeader from '../settings-header.svelte';
	import StremioIntegrationCard from '../stremio-integration-card.svelte';
	import ConnectedIntegrationsCard from './connected-integrations-card.svelte';
	import SyncActivityCard from './sync-activity-card.svelte';
	import type { ActivityFilter, IntegrationsOverviewDTO } from './types';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const ACTIVITY_PAGE_SIZE = 10;

	const section = settingsSection('integrations');
	const online = $derived(sync.online);

	let overview = $state<IntegrationsOverviewDTO>({
		instances: [],
		duplicateProviders: [],
		activity: [],
		pagination: { page: 1, pageSize: ACTIVITY_PAGE_SIZE, total: 0, totalPages: 1 }
	});
	let filter = $state<ActivityFilter>('all');
	let currentPage = $state(1);
	let loading = $state(true);
	let refreshing = $state(false);
	let error = $state<string | null>(null);

	function buildQuery(activeFilter: ActivityFilter, activePage: number): string {
		const base = `page=${activePage}&limit=${ACTIVITY_PAGE_SIZE}`;
		if (activeFilter === 'in' || activeFilter === 'out') {
			return `/api/integrations?${base}&direction=${activeFilter}`;
		}
		if (activeFilter === 'conflict') {
			return `/api/integrations?${base}&action=conflict`;
		}
		return `/api/integrations?${base}`;
	}

	async function loadOverview(
		activeFilter: ActivityFilter = filter,
		activePage: number = currentPage,
		isRefresh = false
	) {
		if (!online) {
			loading = false;
			refreshing = false;
			return;
		}
		if (isRefresh) refreshing = true;
		error = null;
		try {
			const res = await fetch(buildQuery(activeFilter, activePage));
			if (res.status === 401) {
				session.expire('integrations');
				return;
			}
			if (!res.ok) throw new Error(String(res.status));
			overview = (await res.json()) as IntegrationsOverviewDTO;
			currentPage = overview.pagination.page;
		} catch {
			error = "Couldn't load your integrations right now.";
		} finally {
			loading = false;
			refreshing = false;
		}
	}

	onMount(() => {
		void loadOverview();
	});

	function handleFilterChange(next: ActivityFilter) {
		filter = next;
		currentPage = 1;
		void loadOverview(next, 1, true);
	}

	function handlePageChange(nextPage: number) {
		currentPage = nextPage;
		void loadOverview(filter, nextPage, true);
	}

	async function handleSyncNow(id: string) {
		error = null;
		try {
			const res = await fetch(`/api/integrations/${id}/sync`, { method: 'POST' });
			if (res.status === 401) {
				session.expire('integrations');
				return;
			}
			if (!res.ok) {
				error =
					res.status === 404
						? 'That integration could not be found.'
						: "Couldn't request a sync right now.";
				return;
			}
			await loadOverview(filter, currentPage, true);
		} catch {
			error = "Couldn't request a sync right now.";
		}
	}

	async function handleDisconnect(apiTokenId: string) {
		error = null;
		try {
			const res = await fetch(`/api/tokens/${apiTokenId}`, { method: 'DELETE' });
			if (res.status === 401) {
				session.expire('integrations');
				return;
			}
			if (!res.ok && res.status !== 404) {
				error = "Couldn't disconnect that integration.";
				return;
			}
			await loadOverview(filter, currentPage, true);
		} catch {
			error = "Couldn't disconnect that integration right now.";
		}
	}

	async function handleDismiss(id: string) {
		error = null;
		try {
			const res = await fetch(`/api/integrations/${id}`, { method: 'DELETE' });
			if (res.status === 401) {
				session.expire('integrations');
				return;
			}
			if (!res.ok && res.status !== 404) {
				error = "Couldn't dismiss that integration.";
				return;
			}
			await loadOverview(filter, currentPage, true);
		} catch {
			error = "Couldn't dismiss that integration right now.";
		}
	}
</script>

<svelte:head>
	<title>{section.title} · Marquee</title>
</svelte:head>

<SettingsHeader title={section.title} description={section.description} />

<main class="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 pt-3 pb-tab-bar">
	<ConnectedIntegrationsCard
		instances={overview.instances}
		duplicateProviders={overview.duplicateProviders}
		{loading}
		{online}
		{error}
		onSyncNow={handleSyncNow}
		onDisconnect={handleDisconnect}
		onDismiss={handleDismiss}
	/>

	<SyncActivityCard
		activity={overview.activity}
		pagination={overview.pagination}
		{filter}
		{loading}
		{refreshing}
		{online}
		onFilterChange={handleFilterChange}
		onPageChange={handlePageChange}
		onRefresh={() => void loadOverview(filter, currentPage, true)}
	/>

	<StremioIntegrationCard email={data.user.email} bridgeUrl={data.stremioBridgeUrl} />
</main>
