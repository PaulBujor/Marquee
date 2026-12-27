<script lang="ts">
	import { resolve } from '$app/paths';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import AlertTriangleIcon from '@lucide/svelte/icons/alert-triangle';
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import ChevronLeftIcon from '@lucide/svelte/icons/chevron-left';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import {
		formatActionLabel,
		formatProviderName,
		formatRelativeTime,
		type ActivityFilter,
		type IntegrationActivityDTO,
		type IntegrationActivityPagination
	} from './types';

	let {
		activity,
		pagination,
		filter,
		loading,
		refreshing,
		online,
		onFilterChange,
		onPageChange,
		onRefresh
	}: {
		activity: IntegrationActivityDTO[];
		pagination: IntegrationActivityPagination;
		filter: ActivityFilter;
		loading: boolean;
		refreshing: boolean;
		online: boolean;
		onFilterChange: (next: ActivityFilter) => void;
		onPageChange: (nextPage: number) => void;
		onRefresh: () => void;
	} = $props();

	const rangeStart = $derived(
		pagination.total === 0 ? 0 : (pagination.page - 1) * pagination.pageSize + 1
	);
	const rangeEnd = $derived(Math.min(pagination.page * pagination.pageSize, pagination.total));

	const FILTERS: { value: ActivityFilter; label: string }[] = [
		{ value: 'all', label: 'All' },
		{ value: 'in', label: 'Inbound ←' },
		{ value: 'out', label: 'Outbound →' },
		{ value: 'conflict', label: 'Conflicts' }
	];
</script>

<Card.Root>
	<Card.Header class="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
		<div class="flex flex-col gap-1.5">
			<Card.Title>Sync activity</Card.Title>
			<Card.Description>
				Recent changes synced into Marquee, written out to integrations, and conflicts.
			</Card.Description>
		</div>
		<Button
			variant="outline"
			size="sm"
			disabled={!online || loading || refreshing}
			onclick={onRefresh}
		>
			<RefreshCwIcon class="size-3.5 {refreshing ? 'animate-spin' : ''}" />
			Refresh
		</Button>
	</Card.Header>
	<Card.Content class="flex flex-col gap-4">
		<div class="flex flex-wrap gap-1.5">
			{#each FILTERS as option (option.value)}
				<Button
					variant={filter === option.value ? 'default' : 'outline'}
					size="sm"
					disabled={!online && loading}
					onclick={() => onFilterChange(option.value)}
				>
					{option.label}
				</Button>
			{/each}
		</div>

		{#if loading}
			<div class="flex flex-col gap-2">
				<Skeleton class="h-14 w-full rounded-lg" />
				<Skeleton class="h-14 w-full rounded-lg" />
				<Skeleton class="h-14 w-full rounded-lg" />
			</div>
		{:else if activity.length === 0}
			<p class="text-sm text-muted-foreground">
				{#if filter === 'all'}
					No sync activity recorded yet.
				{:else if filter === 'in'}
					No inbound changes from integrations yet.
				{:else if filter === 'out'}
					No outbound updates reported yet.
				{:else}
					No conflicts reported.
				{/if}
			</p>
		{:else}
			<ul class="flex flex-col gap-2">
				{#each activity as item (item.id)}
					{@const isConflict = item.action === 'conflict'}
					{@const label = item.title ?? item.externalId ?? item.mediaId ?? 'Untitled'}
					<li
						class="flex items-start gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2.5"
					>
						<div
							class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full {isConflict
								? 'bg-destructive/15 text-destructive'
								: item.direction === 'in'
									? 'bg-primary/15 text-primary'
									: 'bg-secondary text-secondary-foreground'}"
							aria-hidden="true"
						>
							{#if isConflict}
								<AlertTriangleIcon class="size-3.5" />
							{:else if item.direction === 'in'}
								<ArrowLeftIcon class="size-3.5" />
							{:else}
								<ArrowRightIcon class="size-3.5" />
							{/if}
						</div>

						<div class="min-w-0 flex-1">
							<div class="flex flex-wrap items-baseline justify-between gap-2">
								<div class="min-w-0 truncate text-sm font-medium text-foreground">
									{#if item.mediaType && item.tmdbId !== null}
										<a
											href={resolve('/title/[type]/[id]', {
												type: item.mediaType,
												id: String(item.tmdbId)
											})}
											class="underline-offset-4 hover:underline"
										>
											{label}
										</a>
									{:else}
										<span>{label}</span>
									{/if}
								</div>
								<span class="shrink-0 text-xs text-muted-foreground">
									{formatRelativeTime(item.occurredAt)}
								</span>
							</div>

							<div
								class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
							>
								<Badge variant={isConflict ? 'destructive' : 'outline'}>
									{formatActionLabel(item.action)}
								</Badge>
								{#if item.detail}
									<span class="text-foreground/80">{item.detail}</span>
								{/if}
								<span>·</span>
								<span>{formatProviderName(item.provider)}</span>
								{#if item.tokenLabel}
									<span>({item.tokenLabel})</span>
								{/if}
							</div>
						</div>
					</li>
				{/each}
			</ul>

			{#if pagination.total > 0 && pagination.totalPages > 1}
				<div
					class="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground"
				>
					<span>Showing {rangeStart}–{rangeEnd} of {pagination.total}</span>
					<div class="flex items-center gap-2">
						<Button
							variant="outline"
							size="sm"
							disabled={!online || loading || refreshing || pagination.page <= 1}
							onclick={() => onPageChange(pagination.page - 1)}
						>
							<ChevronLeftIcon class="size-3.5" />
							Previous
						</Button>
						<span class="px-1 text-foreground tabular-nums">
							Page {pagination.page} of {pagination.totalPages}
						</span>
						<Button
							variant="outline"
							size="sm"
							disabled={!online ||
								loading ||
								refreshing ||
								pagination.page >= pagination.totalPages}
							onclick={() => onPageChange(pagination.page + 1)}
						>
							Next
							<ChevronRightIcon class="size-3.5" />
						</Button>
					</div>
				</div>
			{/if}
		{/if}
	</Card.Content>
</Card.Root>
