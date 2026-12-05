<script lang="ts">
	import { resolve } from '$app/paths';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { sync } from '#lib/client/sync/engine.svelte.js';
	import { session } from '#lib/client/session.svelte.js';
	import { stremioConfigureUrl } from '#lib/settings/integrations.js';
	import ReauthDialog from '#lib/components/reauth-dialog.svelte';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';

	let { email = '', bridgeUrl }: { email?: string; bridgeUrl: string } = $props();

	let busy = $state(false);
	let error = $state<string | null>(null);
	let plaintext = $state<string | null>(null);
	let copied = $state(false);
	let reauthOpen = $state(false);
	let reauthRetry = $state<(() => void) | null>(null);

	const online = $derived(sync.online);
	const configureUrl = $derived(stremioConfigureUrl(bridgeUrl));

	function onReauth() {
		reauthOpen = false;
		const retry = reauthRetry;
		reauthRetry = null;
		retry?.();
	}

	async function createStremioToken() {
		busy = true;
		error = null;
		copied = false;
		try {
			const res = await fetch('/api/tokens', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ label: 'Stremio' })
			});
			if (res.status === 401) {
				session.expire('stremio-integration');
				return;
			}
			if (res.status === 403 && email) {
				reauthRetry = () => void createStremioToken();
				reauthOpen = true;
				return;
			}
			if (!res.ok) {
				error =
					res.status === 409
						? 'You have reached the active API token limit — revoke an unused token in Security first.'
						: "Couldn't create a Stremio token right now.";
				return;
			}
			plaintext = ((await res.json()) as { token: string }).token;
		} catch {
			error = "Couldn't create a Stremio token right now.";
		} finally {
			busy = false;
		}
	}

	async function copyToken() {
		if (!plaintext) return;
		try {
			await navigator.clipboard.writeText(plaintext);
			copied = true;
		} catch {
			error = 'Copy failed — select the token and copy it manually.';
		}
	}
</script>

<Card.Root>
	<Card.Header>
		<Card.Title>Stremio</Card.Title>
		<Card.Description>
			Keep your movies, shows, and watched episodes in sync with Stremio via the Marquee Stremio
			bridge.
		</Card.Description>
	</Card.Header>
	<Card.Content class="flex flex-col gap-5">
		<div class="flex flex-col gap-2">
			<p class="text-sm font-medium">Step 1 · Create a Marquee API token</p>
			<p class="text-xs text-muted-foreground">
				Mint a token labelled “Stremio” for the bridge to sync with your library.
			</p>
			{#if plaintext}
				<div class="rounded-lg border border-primary/40 bg-primary/5 p-3">
					<p class="text-sm font-medium">Copy this token now</p>
					<p class="text-xs text-muted-foreground">
						This is the only time you'll see it — copy it before continuing to the bridge.
					</p>
					<div class="mt-2 flex items-center gap-2">
						<code class="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs">
							{plaintext}
						</code>
						<Button variant="outline" size="sm" onclick={copyToken}>
							<CopyIcon class="size-4" />
							{copied ? 'Copied' : 'Copy'}
						</Button>
					</div>
				</div>
			{:else}
				<Button
					class="self-start"
					size="sm"
					onclick={createStremioToken}
					disabled={busy || !online}
				>
					{busy ? 'Working…' : 'Create Stremio token'}
				</Button>
			{/if}
		</div>

		<div class="flex flex-col gap-2 border-t border-border pt-4">
			<p class="text-sm font-medium">Step 2 · Connect on the Stremio bridge</p>
			<p class="text-xs text-muted-foreground">
				Opens the bridge setup page in a new tab. Click “Authorize with Stremio” there to approve
				access, paste your token, and install the personalized addon into Stremio.
			</p>
			{#if online}
				<Button
					href={configureUrl}
					target="_blank"
					rel="noopener noreferrer"
					variant={plaintext ? 'default' : 'outline'}
					size="sm"
					class="self-start"
				>
					Open Stremio bridge
					<ExternalLinkIcon class="size-4" />
				</Button>
			{:else}
				<Button type="button" variant="outline" size="sm" class="self-start" disabled>
					Open Stremio bridge
					<ExternalLinkIcon class="size-4" />
				</Button>
			{/if}
		</div>

		{#if error}
			<p class="text-sm text-destructive">{error}</p>
		{:else if !online}
			<p class="text-sm text-muted-foreground">
				You're offline — setting up Stremio requires a connection.
			</p>
		{/if}
	</Card.Content>
	<Card.Footer class="border-t border-border pt-4">
		<p class="text-xs text-muted-foreground">
			You can view or revoke existing tokens anytime in
			<a href={resolve('/settings/security')} class="underline underline-offset-4">
				Security settings
			</a>.
		</p>
	</Card.Footer>
</Card.Root>

{#if email}
	<ReauthDialog
		bind:open={reauthOpen}
		{email}
		redirectTo="/settings/integrations"
		onSuccess={onReauth}
	/>
{/if}
