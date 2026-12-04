<script lang="ts">
	import { untrack } from 'svelte';
	import { goto, invalidate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import BackButton from '#lib/components/back-button.svelte';
	import EmptyState from '#lib/components/empty-state.svelte';
	import PageHeader from '#lib/components/page-header.svelte';
	import ConfirmDialog from '#lib/components/media/confirm-dialog.svelte';
	import CreditList from '#lib/components/media/credit-list.svelte';
	import CustomMediaForm from '#lib/components/media/custom-media-form.svelte';
	import MediaBadge from '#lib/components/media/media-badge.svelte';
	import MediaTypeLabel from '#lib/components/media/media-type-label.svelte';
	import NextEpisodeRow from '#lib/components/media/next-episode-row.svelte';
	import PosterTile from '#lib/components/media/poster-tile.svelte';
	import TrackingControls from '#lib/components/media/tracking-controls.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { posterUrl } from '#lib/media.js';
	import { navigate } from '#lib/client/navigate.js';
	import { guardedWrite } from '#lib/client/write-guard.js';
	import OfflineAction from '#lib/components/offline-action.svelte';
	import {
		getEpisodeWatches,
		getTrackingByMediaId,
		putCustomMedia,
		putMedia,
		recordEvent,
		recordEvents
	} from '#lib/client/idb/index.js';
	import { sync } from '#lib/client/sync/engine.svelte.js';
	import { createCustomMedia, toCustomMediaInput } from '#lib/custom-media.js';
	import { buildLinkEvents } from '#lib/custom-media-link.js';
	import { TrackingState } from '#lib/tracking/tracking.svelte.js';
	import { isAired, todayIso } from '#lib/tracking/actions.js';
	import { mediaRecordFromSearch } from '#lib/tracking/media-record.js';
	import { tmdbExternalId, tmdbMediaId } from '#lib/sync/events.js';
	import type { MediaSearchResult, SearchResult } from '#lib/server/tmdb/index.js';
	import type { CustomMediaInput } from '#lib/validation/custom-media.js';
	import CheckIcon from '@lucide/svelte/icons/check';
	import FileQuestionIcon from '@lucide/svelte/icons/file-question';
	import Link2Icon from '@lucide/svelte/icons/link-2';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const entry = $derived(data.entry);
	const today = $derived.by(() => {
		void sync.revision;
		return todayIso();
	});
	const linkedHref = $derived.by(() => {
		const route = data.linkedTo?.route;
		if (!route) return null;
		return route.kind === 'custom'
			? resolve('/custom/[id]', { id: route.id })
			: resolve('/title/[type]/[id]', { type: route.type, id: route.id });
	});

	// TrackingState without a media record — the custom row is already in the local store.
	const tracking = $derived.by(() => {
		const id = data.id;
		return untrack(() => new TrackingState(id, null));
	});
	$effect(() => {
		void sync.revision;
		if (entry) tracking.updateType(entry.type);
		tracking.load();
	});
	$effect(() => {
		tracking.updateSeasons(
			data.seasons.map((s) => ({
				seasonNumber: s.seasonNumber,
				episodeCount: s.episodeCount,
				airDate: s.airDate
			}))
		);
		tracking.updateInProduction(entry?.inProduction ?? null);
	});

	let selectedSeason = $state<number | null>(null);
	$effect(() => {
		if (selectedSeason !== null || data.seasons.length === 0) return;
		const next = tracking.nextEpisode();
		selectedSeason = next?.season ?? data.seasons[0].seasonNumber;
	});
	const seasonEpisodes = $derived(
		selectedSeason === null ? [] : data.episodes.filter((e) => e.season === selectedSeason)
	);

	let editOpen = $state(false);
	let saving = $state(false);
	let removeOpen = $state(false);

	const editInitial = $derived<CustomMediaInput | undefined>(
		entry ? toCustomMediaInput(entry, data.seasons, data.credits) : undefined
	);

	async function saveEdit(input: CustomMediaInput) {
		if (!entry || saving) return;
		saving = true;
		try {
			// Same id — rewrites the entry; seasons/episodes rebuilt from form, server reconciles child rows.
			const ok = await guardedWrite(
				() => putCustomMedia(createCustomMedia(input, { id: entry.id })),
				{
					source: 'custom-edit',
					userMessage: "Couldn't save your changes on this device."
				}
			);
			if (!ok) return;
			sync.requestSync();
			editOpen = false;
			await invalidate('app:custom-media');
		} finally {
			saving = false;
		}
	}

	async function removeEntry() {
		await tracking.remove();
		removeOpen = false;
		await goto(resolve('/'));
	}

	let matchOpen = $state(false);
	let candidates = $state<MediaSearchResult[]>([]);
	let searchingMatches = $state(false);
	let matchError = $state(false);
	let linking = $state<string | null>(null);

	const declined = $derived(data.link?.declined === true);

	async function findMatches() {
		if (!entry) return;
		matchOpen = true;
		searchingMatches = true;
		matchError = false;
		try {
			const res = await fetch(`/api/search?q=${encodeURIComponent(entry.title)}`);
			if (!res.ok) throw new Error(String(res.status));
			const body = (await res.json()) as { results: SearchResult[] };
			candidates = body.results
				.filter((r): r is { kind: 'media' } & MediaSearchResult => r.kind === 'media')
				.filter((r) => r.type === entry.type)
				.slice(0, 8);
		} catch {
			matchError = true;
			candidates = [];
		} finally {
			searchingMatches = false;
		}
	}

	async function decline() {
		if (!entry) return;
		const ok = await guardedWrite(() => recordEvent('media.match_declined', entry.id, {}), {
			source: 'custom-match-decline',
			userMessage: "Couldn't save your choice on this device."
		});
		if (!ok) return;
		sync.requestSync();
		matchOpen = false;
		await invalidate('app:custom-media');
	}

	async function link(candidate: MediaSearchResult) {
		if (!entry || linking) return;
		const targetId = tmdbMediaId(candidate.type, candidate.tmdbId);
		linking = targetId;
		try {
			// Seed the snapshot first: the channel needs identity to hydrate, and the title renders on arrival.
			const [row, watches, targetRow] = await Promise.all([
				getTrackingByMediaId(entry.id),
				getEpisodeWatches(entry.id),
				getTrackingByMediaId(targetId)
			]);
			if (!row) return;

			const ok = await guardedWrite(
				async () => {
					await putMedia($state.snapshot(mediaRecordFromSearch(candidate)));
					await recordEvents(
						buildLinkEvents(
							{
								mediaId: entry.id,
								status: row.status,
								favorite: row.favorite,
								rating: row.rating,
								addedAt: row.addedAt,
								statusUpdatedAt: row.statusUpdatedAt,
								favoriteUpdatedAt: row.favoriteUpdatedAt,
								ratingUpdatedAt: row.ratingUpdatedAt
							},
							watches,
							{
								targetId,
								provider: 'tmdb',
								externalId: tmdbExternalId(candidate.type, candidate.tmdbId),
								removedUpdatedAt: targetRow?.removedUpdatedAt ?? 0
							}
						)
					);
				},
				{
					source: 'custom-link',
					userMessage: "Couldn't link this entry on this device."
				}
			);
			if (!ok) return;
			sync.requestSync();
			await goto(
				resolve('/title/[type]/[id]', {
					type: candidate.type,
					id: String(candidate.tmdbId)
				})
			);
		} finally {
			linking = null;
		}
	}
</script>

<svelte:head>
	<title>{entry ? `${entry.title} · Marquee` : 'Marquee'}</title>
</svelte:head>

<PageHeader>
	<div class="flex items-center gap-3">
		<BackButton />
		<span class="truncate font-medium">{entry?.title ?? ''}</span>
	</div>
</PageHeader>

<main class="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 pt-3 pb-tab-bar">
	{#if !entry}
		<EmptyState
			icon={FileQuestionIcon}
			message="This entry hasn't reached this device yet. It'll appear once your library finishes syncing."
		>
			{#snippet action()}
				<Button variant="outline" onclick={() => invalidate('app:custom-media')}>Check again</Button
				>
			{/snippet}
		</EmptyState>
	{:else}
		<div class="flex gap-4">
			<div class="w-28 shrink-0 sm:w-32">
				<PosterTile type={entry.type} posterUrl={null} alt={entry.title} isCustom />
			</div>
			<div class="flex min-w-0 flex-1 flex-col gap-2">
				<h1 class="text-xl leading-tight font-semibold">{entry.title}</h1>
				<div class="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
					<MediaTypeLabel type={entry.type} year={entry.year} />
				</div>
				<div class="flex flex-wrap items-center gap-2">
					<MediaBadge variant="custom">Not yet matched</MediaBadge>
				</div>
			</div>
		</div>

		{#if !tracking.ready}
			<div class="flex items-center gap-2" aria-hidden="true">
				<Skeleton class="h-9 w-44 rounded-full" />
				<Skeleton class="size-9 rounded-full" />
			</div>
		{:else}
			{#if entry.type === 'show' && tracking.view.tracked}
				<NextEpisodeRow {tracking} />
			{/if}
			<TrackingControls {tracking} type={entry.type} />
		{/if}

		{#if entry.overview}
			<p class="text-sm leading-relaxed text-muted-foreground">{entry.overview}</p>
		{/if}

		{#if data.credits.length > 0}
			<section class="flex flex-col gap-2">
				<h2 class="text-sm font-medium">Cast &amp; crew</h2>
				<CreditList credits={data.credits} />
			</section>
		{/if}

		<div class="flex flex-wrap gap-2">
			<Button variant="outline" size="sm" onclick={() => (editOpen = true)}>
				<PencilIcon class="size-4" />
				Edit details
			</Button>
		</div>

		<section class="flex flex-col gap-3 border-t border-dashed border-border pt-4">
			{#if data.linkedTo}
				<p class="text-sm leading-relaxed text-muted-foreground">
					{#if data.linkedTo.title}
						This entry is already linked to <span class="font-medium text-foreground"
							>{data.linkedTo.title}</span
						>.
					{:else}
						This entry is already linked to a database title.
					{/if}
				</p>
				{#if linkedHref}
					<Button variant="outline" class="w-full" onclick={() => navigate(linkedHref)}>
						<Link2Icon class="size-4" />
						View linked title
					</Button>
				{/if}
			{:else}
				<p class="text-sm leading-relaxed text-muted-foreground">
					This is your own entry — everything on it is what you typed, and it hasn't been matched to
					a database entry. You can look for a match whenever you like; nothing is matched without
					you saying so.
				</p>

				{#if !matchOpen}
					{#if sync.online}
						<Button
							variant="outline"
							class="w-full"
							data-spec-ref="custom-entry-manual-link-button"
							onclick={findMatches}
						>
							<Link2Icon class="size-4" />
							{declined ? 'Look for a match again' : 'Search for a match'}
						</Button>
					{:else}
						<OfflineAction message="Searching for a match needs a connection.">
							Search for a match
						</OfflineAction>
					{/if}
				{:else}
					<div class="flex flex-col gap-2">
						<h2 class="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
							Possible matches
						</h2>
						{#if searchingMatches}
							<ul class="flex flex-col gap-3">
								{#each [0, 1, 2] as i (i)}
									<li class="flex items-center gap-3">
										<Skeleton class="aspect-[2/3] w-10 rounded-sm" />
										<div class="flex flex-1 flex-col gap-2">
											<Skeleton class="h-4 w-1/2" />
											<Skeleton class="h-3 w-1/4" />
										</div>
									</li>
								{/each}
							</ul>
						{:else if matchError}
							<p class="text-sm text-muted-foreground">
								Couldn't reach the database just now. Try again in a moment.
							</p>
						{:else if candidates.length === 0}
							<p class="text-sm text-muted-foreground">
								Nothing matching “{entry.title}”. It stays your own entry — try again later, or edit
								the title if it might be listed differently.
							</p>
						{:else}
							<ul class="flex flex-col">
								{#each candidates as candidate (candidate.tmdbId)}
									<li class="flex items-center gap-3 border-b border-border py-2 last:border-b-0">
										<div class="w-10 shrink-0">
											<PosterTile
												type={candidate.type}
												posterUrl={posterUrl(candidate.posterPath)}
												alt={candidate.title}
											/>
										</div>
										<div class="flex min-w-0 flex-1 flex-col">
											<span class="truncate text-sm font-medium">{candidate.title}</span>
											<span class="text-xs text-muted-foreground">{candidate.year ?? '—'}</span>
										</div>
										<Button
											size="sm"
											class="shrink-0"
											disabled={linking !== null}
											onclick={() => link(candidate)}
										>
											Link
										</Button>
									</li>
								{/each}
							</ul>
						{/if}
						<div class="flex gap-2">
							<Button variant="ghost" size="sm" onclick={decline}>None of these</Button>
							<Button variant="ghost" size="sm" onclick={() => (matchOpen = false)}>Close</Button>
						</div>
					</div>
				{/if}
			{/if}
		</section>

		{#if entry.type === 'show' && data.seasons.length > 0}
			<section class="flex flex-col gap-3">
				<h2 class="text-sm font-medium">Episodes</h2>
				{#if data.seasons.length > 1}
					<div class="-mx-5 flex gap-2 overflow-x-auto px-5 pb-1">
						{#each data.seasons as season (season.seasonNumber)}
							<Button
								variant={selectedSeason === season.seasonNumber ? 'default' : 'outline'}
								size="sm"
								class="shrink-0"
								onclick={() => (selectedSeason = season.seasonNumber)}
							>
								Season {season.seasonNumber}
							</Button>
						{/each}
					</div>
				{/if}
				<ul class="flex flex-col">
					{#each seasonEpisodes as episode (`${episode.season}x${episode.episode}`)}
						{@const watched = tracking.isWatched(episode.season, episode.episode)}
						<li class="flex items-center gap-3 border-b border-border py-2 last:border-b-0">
							<span class="w-10 shrink-0 text-sm text-muted-foreground">
								E{episode.episode}
							</span>
							<span class="min-w-0 flex-1 truncate text-sm">
								{episode.name || `Episode ${episode.episode}`}
							</span>
							{#if isAired(episode, today)}
								<Button
									variant={watched ? 'default' : 'outline'}
									size="icon"
									class="size-8 shrink-0 rounded-full"
									aria-pressed={watched}
									aria-label={`Mark season ${episode.season} episode ${episode.episode} ${
										watched ? 'unwatched' : 'watched'
									}`}
									disabled={tracking.busy}
									onclick={() =>
										tracking.setEpisodeWatched(episode.season, episode.episode, !watched)}
								>
									<CheckIcon class="size-4" />
								</Button>
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{:else if entry.type === 'show'}
			<p class="text-sm text-muted-foreground">
				No seasons yet. Add them under <span class="font-medium">Edit details</span> to tick episodes
				off as you watch.
			</p>
		{/if}

		<div class="pt-2">
			<Button
				variant="ghost"
				size="sm"
				class="text-destructive"
				onclick={() => (removeOpen = true)}
			>
				Delete this entry
			</Button>
		</div>
	{/if}
</main>

{#if entry}
	<CustomMediaForm bind:open={editOpen} initial={editInitial} busy={saving} onsubmit={saveEdit} />
	<ConfirmDialog
		bind:open={removeOpen}
		title="Delete this entry?"
		description="It comes off your lists along with anything you've marked watched. The entry stays searchable so you can add it back."
		confirmLabel="Delete"
		confirmVariant="destructive"
		busy={tracking.busy}
		onconfirm={removeEntry}
	/>
{/if}
