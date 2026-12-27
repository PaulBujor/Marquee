<script lang="ts">
	import * as Card from '#lib/components/ui/card/index.js';
	import { Badge, type BadgeVariant } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import AlertTriangleIcon from '@lucide/svelte/icons/alert-triangle';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import ChevronUpIcon from '@lucide/svelte/icons/chevron-up';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import UnlinkIcon from '@lucide/svelte/icons/unlink';
	import XIcon from '@lucide/svelte/icons/x';
	import {
		formatDateTime,
		formatProviderName,
		formatRelativeTime,
		type IntegrationInstanceDTO,
		type IntegrationStatus
	} from './types';

	let {
		instances,
		duplicateProviders,
		loading,
		online,
		error,
		onSyncNow,
		onDisconnect,
		onDismiss
	}: {
		instances: IntegrationInstanceDTO[];
		duplicateProviders: string[];
		loading: boolean;
		online: boolean;
		error: string | null;
		onSyncNow: (id: string) => Promise<void>;
		onDisconnect: (apiTokenId: string) => Promise<void>;
		onDismiss: (id: string) => Promise<void>;
	} = $props();

	let busyId = $state<string | null>(null);
	let confirmingTokenId = $state<string | null>(null);
	let expandedIds = $state<Record<string, boolean>>({});

	function statusLabel(status: IntegrationStatus): string {
		switch (status) {
			case 'ok':
				return 'Healthy';
			case 'error':
				return 'Error';
			case 'auth_failed':
				return 'Auth failed';
		}
	}

	function statusVariant(status: IntegrationStatus): BadgeVariant {
		switch (status) {
			case 'ok':
				return 'default';
			case 'error':
			case 'auth_failed':
				return 'destructive';
		}
	}

	function toggleExpanded(id: string) {
		expandedIds = { ...expandedIds, [id]: !expandedIds[id] };
	}

	function isSyncPending(instance: IntegrationInstanceDTO): boolean {
		if (instance.syncRequestedAt === null) return false;
		return instance.lastRunAt === null || instance.syncRequestedAt > instance.lastRunAt;
	}

	async function handleSync(id: string) {
		busyId = id;
		try {
			await onSyncNow(id);
		} finally {
			busyId = null;
		}
	}

	async function handleDisconnect(apiTokenId: string) {
		busyId = apiTokenId;
		try {
			await onDisconnect(apiTokenId);
		} finally {
			busyId = null;
			confirmingTokenId = null;
		}
	}

	async function handleDismiss(id: string) {
		busyId = id;
		try {
			await onDismiss(id);
		} finally {
			busyId = null;
		}
	}
</script>

<Card.Root>
	<Card.Header>
		<Card.Title>Connected integrations</Card.Title>
		<Card.Description>
			Monitor synced bridge instances, resolve duplicates, or request an immediate sync.
		</Card.Description>
	</Card.Header>
	<Card.Content class="flex flex-col gap-4">
		{#if duplicateProviders.length > 0}
			<div
				class="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm"
			>
				<AlertTriangleIcon class="mt-0.5 size-4 shrink-0 text-destructive" />
				<div class="flex flex-col gap-1">
					<p class="font-medium text-foreground">
						Multiple active {duplicateProviders.map(formatProviderName).join(', ')} connections detected
					</p>
					<p class="text-xs text-muted-foreground">
						Having more than one bridge connected to the same account can cause duplicate or
						conflicting updates. Disconnect any extra connection you no longer use.
					</p>
				</div>
			</div>
		{/if}

		{#if loading}
			<div class="flex flex-col gap-3">
				<Skeleton class="h-24 w-full rounded-lg" />
				<Skeleton class="h-20 w-full rounded-lg" />
			</div>
		{:else if instances.length === 0}
			<p class="text-sm text-muted-foreground">
				No integrations have reported in yet. Once a bridge completes a check or sync, it will
				appear here.
			</p>
		{:else}
			<ul class="flex flex-col gap-3">
				{#each instances as instance (instance.id)}
					{@const hasDetails = Boolean(instance.lastError) || instance.conflicts.length > 0}
					{@const expanded = Boolean(expandedIds[instance.id])}
					{@const syncPending = isSyncPending(instance)}
					<li class="flex flex-col gap-3 rounded-lg border border-border bg-muted/40 p-3.5">
						<div class="flex flex-wrap items-start justify-between gap-3">
							<div class="flex min-w-0 flex-col gap-1.5">
								<div class="flex flex-wrap items-center gap-2">
									<Badge variant="outline">{formatProviderName(instance.provider)}</Badge>
									<Badge variant={statusVariant(instance.status)}>
										{statusLabel(instance.status)}
									</Badge>
									{#if instance.tokenLabel}
										<span class="text-sm font-medium text-foreground">{instance.tokenLabel}</span>
									{/if}
									{#if instance.tokenRevokedAt !== null}
										<Badge variant="secondary">Token revoked</Badge>
									{/if}
								</div>
								<p class="font-mono text-xs text-muted-foreground">{instance.instanceId}</p>
							</div>

							<div class="flex flex-wrap items-center gap-2">
								{#if instance.tokenRevokedAt === null && instance.apiTokenId}
									<Button
										variant="outline"
										size="sm"
										disabled={!online || busyId === instance.id || syncPending}
										onclick={() => handleSync(instance.id)}
									>
										<RefreshCwIcon class="size-3.5" />
										{syncPending
											? 'Sync requested'
											: busyId === instance.id
												? 'Requesting…'
												: 'Sync now'}
									</Button>

									{#if confirmingTokenId === instance.apiTokenId}
										<Button
											variant="destructive"
											size="sm"
											disabled={!online || busyId === instance.apiTokenId}
											onclick={() => handleDisconnect(instance.apiTokenId!)}
										>
											Confirm disconnect
										</Button>
										<Button variant="ghost" size="sm" onclick={() => (confirmingTokenId = null)}>
											Cancel
										</Button>
									{:else}
										<Button
											variant="ghost"
											size="sm"
											disabled={!online || busyId === instance.apiTokenId}
											onclick={() => (confirmingTokenId = instance.apiTokenId)}
										>
											<UnlinkIcon class="size-3.5" />
											Disconnect
										</Button>
									{/if}
								{/if}

								<Button
									variant="ghost"
									size="icon-sm"
									aria-label="Dismiss integration"
									disabled={!online || busyId === instance.id}
									onclick={() => handleDismiss(instance.id)}
								>
									<XIcon class="size-4" />
								</Button>
							</div>
						</div>

						<div class="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-4">
							<div>
								<span class="text-muted-foreground">Created:</span>
								<span class="ml-1 text-foreground">{formatDateTime(instance.createdAt)}</span>
							</div>
							<div>
								<span class="text-muted-foreground">Last checked:</span>
								<span class="ml-1 text-foreground">{formatRelativeTime(instance.lastProbeAt)}</span>
							</div>
							<div>
								<span class="text-muted-foreground">Last sync:</span>
								<span class="ml-1 text-foreground">{formatRelativeTime(instance.lastRunAt)}</span>
							</div>
							<div>
								<span class="text-muted-foreground">Last change:</span>
								<span class="ml-1 text-foreground">
									{formatRelativeTime(instance.lastAppliedAt)}
								</span>
							</div>
						</div>

						{#if instance.lastCounts}
							<div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
								<span
									>Applied: <strong class="font-medium text-foreground"
										>{instance.lastCounts.applied}</strong
									></span
								>
								<span
									>Created: <strong class="font-medium text-foreground"
										>{instance.lastCounts.created}</strong
									></span
								>
								<span
									>Conflicts: <strong class="font-medium text-foreground"
										>{instance.lastCounts.conflicted}</strong
									></span
								>
								<span
									>Skipped: <strong class="font-medium text-foreground"
										>{instance.lastCounts.skipped}</strong
									></span
								>
							</div>
						{/if}

						{#if hasDetails}
							<div class="border-t border-border pt-2">
								<Button
									variant="ghost"
									size="sm"
									class="-ml-2 h-7 text-xs"
									onclick={() => toggleExpanded(instance.id)}
								>
									{#if expanded}
										<ChevronUpIcon class="size-3.5" />
										Hide details
									{:else}
										<ChevronDownIcon class="size-3.5" />
										Show details
										{#if instance.conflicts.length > 0}
											({instance.conflicts.length}
											{instance.conflicts.length === 1 ? 'conflict' : 'conflicts'})
										{/if}
									{/if}
								</Button>
								{#if expanded}
									<div class="mt-2 flex flex-col gap-2 text-xs">
										{#if instance.lastError}
											<p class="rounded bg-destructive/10 px-2.5 py-2 text-destructive">
												{instance.lastError}
											</p>
										{/if}
										{#if instance.conflicts.length > 0}
											<ul class="flex flex-col gap-1">
												{#each instance.conflicts as conflict (`${conflict.id}:${conflict.reason}`)}
													<li
														class="flex items-center justify-between gap-2 rounded bg-background/60 px-2.5 py-1.5"
													>
														<span class="font-mono text-foreground">{conflict.id}</span>
														<span class="text-muted-foreground">{conflict.reason}</span>
													</li>
												{/each}
											</ul>
										{/if}
									</div>
								{/if}
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}

		{#if error}
			<p class="text-sm text-destructive">{error}</p>
		{:else if !online}
			<p class="text-sm text-muted-foreground">
				You're offline — managing integrations requires a connection.
			</p>
		{/if}
	</Card.Content>
</Card.Root>
