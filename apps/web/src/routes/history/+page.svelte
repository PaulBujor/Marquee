<script lang="ts">
	/**
	 * Time travel. The rewind control is a **tape**: a horizontal strip of event tiles scrolling
	 * under a fixed pointer — dragged, flung, wheeled or stepped. The panel names the event under
	 * the pointer and undoes just that event; the bulk restore stays behind its own confirmation.
	 *
	 * The log is never loaded whole. The tape holds a window of events around the pointer, the
	 * projected state moves one event at a time (see `history/cursor.ts`), and the panel is derived
	 * once the pointer settles — so a heavy account costs the same frames as a light one.
	 *
	 * Every undo is a *new* event that pulls the present back — see `restore.ts`.
	 */
	import PageHeader from '#lib/components/page-header.svelte';
	import BackButton from '#lib/components/back-button.svelte';
	import PosterTile from '#lib/components/media/poster-tile.svelte';
	import Tape from '#lib/components/history/tape.svelte';
	import { Button, buttonVariants } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';
	import {
		countEventsThrough,
		forEachEventInRange,
		getAllMedia,
		getEvent,
		getEventCount,
		getEventPage,
		getEventWindow,
		getEventsForMedia,
		getNewestEventFor,
		getPresentReplay,
		stepOf,
		type ClientMedia
	} from '#lib/client/idb/index.js';
	import { restoreTitles } from '#lib/client/history/restore.js';
	import {
		CHECKPOINT_EVENTS,
		JOURNAL_EVENTS,
		checkpointFor,
		countTouched,
		createCursor,
		cursorAt,
		restoreCheckpoint,
		stash,
		stepBack,
		stepForward,
		type HistoryCursor
	} from '#lib/client/history/cursor.js';
	import {
		WINDOW_EVENTS,
		WINDOW_PAGE,
		windowEnd,
		windowGrowth,
		windowHolds,
		trimWindow,
		type EventWindow
	} from '#lib/client/history/window.js';
	import { sync } from '#lib/client/sync/engine.svelte.js';
	import { backfillHistory, type BackfillProgress } from '#lib/client/sync/backfill.js';
	import { dayOf, settleIndex, type DayAnchor } from '#lib/sync/tape.js';
	import {
		STATUS_LABELS,
		compensatingEventCount,
		diffStates,
		eventDiffFor,
		eventSummary,
		relativeAgo,
		replayState,
		summarize,
		type HistoryState,
		type TitleDiff
	} from '#lib/sync/history.js';
	import type { EventEnvelope } from '#lib/sync/events.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	/** Everything the panel reads, derived from the cursor once the pointer settles. */
	interface Panel {
		step: number;
		counts: { titles: number; episodes: number };
		diffs: TitleDiff[];
		diffEvents: number;
		event: EventEnvelope | undefined;
		changes: TitleDiff | null;
		eventEvents: number;
		touched: number;
	}

	/** One jump target the title filter found. */
	interface Match {
		step: number;
		title: string;
		at: number;
	}

	const CHIP_LIMIT = 7;
	const MATCH_CANDIDATES = 10;
	const MATCHES_SHOWN = 5;
	/** A flick reports many crossings; only the one it lands on is worth projecting. */
	const PROJECT_DEBOUNCE_MS = 120;

	/** Events the tape can seek to — the log's size, not what is loaded. */
	let count = $state(0);
	/** The slice of events the tape holds, around the pointer. */
	let logWindow = $state.raw<EventWindow>({ start: 0, events: [] });
	/** The pointer's settled step: `0` is the start of the log, `count` is now. */
	let index = $state(0);
	let panel = $state.raw<Panel | null>(null);
	let media = $state.raw(new Map<string, ClientMedia>());
	let chips = $state.raw<DayAnchor[]>([]);
	let matches = $state.raw<Match[]>([]);
	/** Epoch ms "now" is measured from for this view of the log. */
	let anchor = $state(Date.now());
	let query = $state('');
	let ready = $state(false);
	let busy = $state(false);
	let status = $state('');
	/** Set while the one-time fill of the account's older history is running. */
	let backfill = $state<BackfillProgress | null>(null);

	// Deliberately outside `$state`: the cursor holds the whole library and the window holds
	// thousands of events, and neither is something a component should deep-proxy.
	let cursor: HistoryCursor = createCursor();
	let present: HistoryState = { tracking: {}, episodes: {} };
	/** Each title's last touched step, from the warm replay — see `countTouched`. */
	let lastTouch: Record<string, number> = {};
	let warming: Promise<void> | null = null;
	/** Mirrors `projecting`: a walk that a newer `load()` superseded must not adopt its cursor. */
	let warmGeneration = 0;
	let growing = false;
	let loading = false;
	let reload = false;
	let projecting = 0;
	let queued: Promise<void> = Promise.resolve();
	let projectTimer: ReturnType<typeof setTimeout> | null = null;
	let matchToken = 0;

	const momentFormat = new Intl.DateTimeFormat(undefined, {
		weekday: 'short',
		month: 'short',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit'
	});

	function momentAt(ms: number): string {
		return momentFormat.format(new Date(ms));
	}

	function record(mediaId: string | undefined): ClientMedia | undefined {
		return mediaId ? media.get(mediaId) : undefined;
	}

	/** The 3–7 character glyph a tile carries — the whole label the 44px width has room for. */
	function shortLabel(event: EventEnvelope): string {
		switch (event.type) {
			case 'episode.watched':
			case 'episode.unwatched': {
				const { season, episode } = event.payload as { season: number; episode: number };
				return `S${season}E${episode}`;
			}
			case 'tracking.rated': {
				const { rating } = event.payload as { rating: number | null };
				return rating === null ? 'unrated' : `★${rating}`;
			}
			case 'tracking.added':
				return 'added';
			case 'tracking.removed':
				return 'removed';
			case 'tracking.favorite_toggled':
				return '♥';
			default:
				return 'status';
		}
	}

	async function load(): Promise<void> {
		if (loading) {
			reload = true;
			return;
		}
		loading = true;
		try {
			do {
				reload = false;
				await read();
			} while (reload);
		} finally {
			loading = false;
		}
	}

	async function read(): Promise<void> {
		const [total, replay, records] = await Promise.all([
			getEventCount(),
			getPresentReplay(),
			getAllMedia()
		]);
		present = replayState(replay);
		media = new Map(records.map((record) => [record.id, record]));
		anchor = Date.now();
		const first = !ready;
		if (!first && total === count) {
			// Nothing in the log moved; the projection still stands, only the present was re-read.
			queueProjection(index);
			return;
		}
		// A rewind's own events land at the end, but a pull can land anywhere in the order, so any
		// change to the count rebuilds the ordinals the tape and the cursor work in.
		const atNow = first || index === count;
		count = total;
		// The log grows at the *past* end (a pull, or the one-time backfill), so a pointer resting on
		// now stays on now instead of sliding back to the same ordinal of a much longer log.
		index = atNow ? total : settleIndex(index, total);
		logWindow = await getEventWindow(index, WINDOW_EVENTS);
		cursor = cursorAt(total, replay);
		ready = true;
		warm(total);
		loadChips();
		queueProjection(index);
	}

	/**
	 * Walks the log into the cursor once, so the tape can move both ways from the first touch. Only
	 * the tail is journalled: that's as far back as a flick reaches before a checkpoint takes over.
	 *
	 * Walks into a **fresh** cursor and adopts it on completion. Seeding `cursorAt(total, …)` and then
	 * walking that same object over every event left `cursor.step` at twice the log length, with undo
	 * records captured against the present — a whole-log replay nested inside the real one.
	 */
	function warm(total: number): void {
		const touched: Record<string, number> = {};
		const walking = createCursor();
		const generation = ++warmGeneration;
		const walk = (async () => {
			try {
				await forEachEventInRange(0, total, (event, ordinal) => {
					if (!event.type.startsWith('media.')) touched[event.entityId] = ordinal + 1;
					stepForward(walking, event, ordinal + 1 > total - JOURNAL_EVENTS);
				});
				// Adopt only while this walk is still the current one: a newer load() supersedes it.
				if (warmGeneration === generation) {
					cursor = walking;
					lastTouch = touched;
				}
			} catch (err) {
				console.error('history: could not walk the log into the cursor', err);
			} finally {
				if (warmGeneration === generation) warming = null;
			}
		})();
		warming = walk;
	}

	/** One chip per local day with events, newest first, each seeking by timestamp — never by scan. */
	async function loadChips(): Promise<void> {
		const found: DayAnchor[] = [];
		let step = count;
		let at = count > 0 ? (await getEvent(count - 1))?.clientCreatedAt : undefined;
		while (step > 0 && found.length < CHIP_LIMIT && at !== undefined) {
			const day = dayOf(at);
			found.push({ step, label: day.label });
			const before = await countEventsThrough(day.start - 1);
			if (before >= step) break;
			step = before;
			at = step > 0 ? (await getEvent(step - 1))?.clientCreatedAt : undefined;
		}
		chips = found;
	}

	// Re-read on every sync that moved data, so another device's events land in the log too.
	$effect(() => {
		if (!data.user) return;
		void sync.revision;
		void load();
	});

	// One-time fill of the account's older history: a device only ever stored what it pulled from its
	// then-cursor onward. Runs beside the page rather than gating it, and only once — the marker in
	// `meta` makes it resumable and then final.
	$effect(() => {
		if (!data.user) return;
		let live = true;
		void backfillHistory({
			onProgress: (progress) => {
				if (live) backfill = progress;
			}
		})
			.catch((err) => console.error('history: could not load the earlier log', err))
			.finally(() => {
				if (!live) return;
				backfill = null;
				void load();
			});
		return () => {
			live = false;
		};
	});

	function queueProjection(target: number): void {
		if (projectTimer) clearTimeout(projectTimer);
		projectTimer = setTimeout(() => {
			projectTimer = null;
			const mine = ++projecting;
			queued = queued
				.then(() => project(target, mine))
				.catch((err) => console.error('history: projection failed', err));
		}, PROJECT_DEBOUNCE_MS);
	}

	$effect(() => {
		if (!ready) return;
		queueProjection(index);
	});

	async function project(target: number, mine: number): Promise<void> {
		if (mine !== projecting) return;
		if (warming) await warming;
		await moveCursor(target);
		if (mine !== projecting) return;
		const state = replayState(cursor.replay);
		const diffs = diffStates(present, state);
		const event = await eventAt(cursor.step);
		const changes = event ? eventDiffFor(await getEventsForMedia(event.entityId), event) : null;
		if (mine !== projecting) return;
		panel = {
			step: cursor.step,
			counts: summarize(state),
			diffs,
			diffEvents: compensatingEventCount(diffs),
			event,
			changes,
			eventEvents: changes ? compensatingEventCount([changes]) : 0,
			touched: countTouched(lastTouch, cursor.step)
		};
	}

	/**
	 * Walks the cursor to `target`. Held events cover the move in the common case (a drag, a flick's
	 * landing); anything further restores the nearest checkpoint and replays from there.
	 */
	async function moveCursor(target: number): Promise<void> {
		if (cursor.step === target) return;
		if (target > cursor.step && target <= windowEnd(logWindow) && cursor.step >= logWindow.start) {
			for (let at = cursor.step; at < target; at += 1) {
				stepForward(cursor, logWindow.events[at - logWindow.start]);
			}
			return;
		}
		if (target < cursor.step && cursor.step - target <= cursor.journal.length) {
			while (cursor.step > target) stepBack(cursor);
			return;
		}
		if (Math.abs(target - cursor.step) >= CHECKPOINT_EVENTS) stash(cursor);
		const base = checkpointFor(cursor, target);
		restoreCheckpoint(cursor, base);
		await forEachEventInRange(base, target, (event) => stepForward(cursor, event));
		stash(cursor);
	}

	/** The event at `step`, from the window when it's held — a jump can land outside it for a frame. */
	async function eventAt(step: number): Promise<EventEnvelope | undefined> {
		if (step <= 0) return undefined;
		if (windowHolds(logWindow, step)) return logWindow.events[step - 1 - logWindow.start];
		return getEvent(step - 1);
	}

	/**
	 * Keeps the window around the pointer: a page at a time as it nears an edge — that margin is the
	 * prefetch — and a fresh window when a flick lands further than any prefetch could reach.
	 */
	$effect(() => {
		const at = index;
		const window = logWindow;
		if (!ready || growing) return;
		growing = true;
		void fit(at, window).finally(() => {
			growing = false;
		});
	});

	/** One step: re-seat the window on the pointer, or extend the edge it is heading for. */
	async function fit(at: number, window: EventWindow): Promise<void> {
		if (at < window.start || at > windowEnd(window)) {
			logWindow = await getEventWindow(at, WINDOW_EVENTS);
			return;
		}
		const side = windowGrowth(window, at, count);
		if (!side) return;
		logWindow = side === 'back' ? await growBack(window) : await growForward(window);
	}

	async function growForward(window: EventWindow): Promise<EventWindow> {
		const page = await getEventPage(windowEnd(window), WINDOW_PAGE);
		if (page.length === 0) return window;
		return trimWindow({ start: window.start, events: [...window.events, ...page] }, index);
	}

	async function growBack(window: EventWindow): Promise<EventWindow> {
		const from = Math.max(0, window.start - WINDOW_PAGE);
		const page = await getEventPage(from, window.start - from);
		if (page.length === 0) return window;
		return trimWindow({ start: from, events: [...page, ...window.events] }, index);
	}

	const shown = $derived(panel?.step ?? index);
	const counts = $derived(panel?.counts ?? { titles: 0, episodes: 0 });
	const sinceDiffs = $derived<readonly TitleDiff[]>(panel?.diffs ?? []);
	const sinceEventCount = $derived(panel?.diffEvents ?? 0);
	const selected = $derived(panel?.event);
	const eventChanges = $derived(panel?.changes ?? null);
	const eventUndoCount = $derived(panel?.eventEvents ?? 0);
	const touched = $derived(panel?.touched ?? 0);
	const selectedAgo = $derived(selected ? relativeAgo(anchor - selected.clientCreatedAt) : 'now');
	const tapeValue = $derived(
		selected ? `${selectedAgo}, ${eventSummary(selected)}` : 'the start of the log'
	);

	/** Titles matching the jump filter, newest event first — seeks by index, never by scanning the log. */
	$effect(() => {
		const needle = query.trim().toLowerCase();
		const mine = ++matchToken;
		if (needle.length < 2) {
			matches = [];
			return;
		}
		void findMatches(needle, mine);
	});

	async function findMatches(needle: string, mine: number): Promise<void> {
		const candidates = [...media.values()]
			.filter((item) => item.title.toLowerCase().includes(needle))
			.slice(0, MATCH_CANDIDATES);
		const found = await Promise.all(
			candidates.map(async (item) => {
				const event = await getNewestEventFor(item.id);
				if (!event) return null;
				return { step: await stepOf(event), title: item.title, at: event.clientCreatedAt };
			})
		);
		if (mine !== matchToken) return;
		matches = found
			.filter((match): match is Match => match !== null)
			.sort((a, b) => b.at - a.at)
			.slice(0, MATCHES_SHOWN);
	}

	function jumpTo(step: number): void {
		index = settleIndex(step, count);
		query = '';
	}

	/** What the since-list says changed about one title, in the order events are written. */
	function changes(diff: TitleDiff): string[] {
		const out: string[] = [];
		if (diff.remove) out.push('Off your lists');
		else if (diff.readd) {
			out.push(`Back on your lists · ${STATUS_LABELS[diff.status ?? 'want_to_watch']}`);
		} else if (diff.status) out.push(`Status → ${STATUS_LABELS[diff.status]}`);
		if (diff.favorite !== undefined) out.push(diff.favorite ? 'Favorite' : 'Not a favorite');
		if (diff.rating !== undefined) {
			out.push(diff.rating === null ? 'Rating cleared' : `Rating → ${diff.rating}`);
		}
		const count = (n: number) => `${n} episode${n === 1 ? '' : 's'}`;
		if (diff.episodes.watched.length) out.push(`+${count(diff.episodes.watched.length)} watched`);
		if (diff.episodes.unwatched.length) {
			out.push(`−${count(diff.episodes.unwatched.length)} watched`);
		}
		return out;
	}

	async function restore(list: readonly TitleDiff[]) {
		if (list.length === 0 || busy) return;
		busy = true;
		try {
			const written = await restoreTitles(list);
			sync.requestSync();
			await load();
			status = `Rewound ${list.length} title${list.length === 1 ? '' : 's'} — ${written} event${written === 1 ? '' : 's'} written.`;
		} catch (err) {
			console.error('history: rewind failed', err);
			status = "Couldn't rewind that. Please try again.";
		} finally {
			busy = false;
		}
	}
</script>

{#snippet tile(step: number, isGhost: boolean)}
	{#if isGhost}
		<div class="h-full w-full rounded-sm bg-border/60"></div>
	{:else if step === 0}
		<div
			class="flex h-full w-full items-center justify-center rounded-sm border border-dashed border-border text-[9px] text-muted-foreground"
		>
			start
		</div>
	{:else if !windowHolds(logWindow, step)}
		<div class="h-full w-full rounded-sm bg-border/20"></div>
	{:else}
		{@const event = logWindow.events[step - 1 - logWindow.start]}
		{@const item = record(event.entityId)}
		<div class="flex h-full w-full flex-col items-center gap-1" class:opacity-60={step !== index}>
			<div class="flex w-full flex-1 items-center justify-center overflow-hidden">
				<PosterTile
					type={item?.type ?? 'movie'}
					mediaId={event.entityId}
					posterPath={item?.posterPath ?? null}
					isCustom={item?.source === 'custom'}
					alt={item?.title ?? 'Removed title'}
				/>
			</div>
			<span
				class="w-full text-center text-[8px] leading-none whitespace-nowrap text-muted-foreground"
			>
				{shortLabel(event)}
			</span>
		</div>
	{/if}
{/snippet}

<svelte:head><title>Rewind · Marquee</title></svelte:head>

<PageHeader>
	<div class="flex min-h-10 items-center gap-3">
		<BackButton />
		<h1 class="font-serif text-xl font-semibold">Rewind</h1>
	</div>
</PageHeader>

<main class="mx-auto flex w-full max-w-3xl flex-col gap-4 px-5 pt-3 pb-tab-bar">
	<section class="flex flex-col gap-3 rounded-xl border bg-card p-4">
		<div class="flex flex-col gap-1">
			<Input
				bind:value={query}
				placeholder="Jump to a title…"
				class="h-9 text-sm"
				aria-label="Jump to a title"
			/>
			{#if matches.length > 0}
				<ul class="flex flex-col gap-1">
					{#each matches as match (match.step)}
						<li>
							<button
								type="button"
								class="flex w-full items-baseline justify-between gap-3 rounded-sm px-2 py-1 text-left text-sm hover:bg-secondary"
								onclick={() => jumpTo(match.step)}
							>
								<span class="truncate">{match.title}</span>
								<span class="shrink-0 text-xs text-muted-foreground">
									{relativeAgo(anchor - match.at)}
								</span>
							</button>
						</li>
					{/each}
				</ul>
			{:else if query.trim().length >= 2}
				<p class="px-2 text-xs text-muted-foreground">No event for that title.</p>
			{/if}
		</div>

		{#if chips.length > 0}
			<div class="no-scrollbar flex items-center gap-1 overflow-x-auto">
				{#each chips as chip (chip.step)}
					<Button
						variant={index === chip.step ? 'default' : 'outline'}
						size="sm"
						class="shrink-0"
						onclick={() => jumpTo(chip.step)}
					>
						{chip.label}
					</Button>
				{/each}
			</div>
		{/if}

		{#if backfill && count === 0}
			<p class="py-10 text-center text-sm text-muted-foreground" role="status">
				Loading your history — {backfill.loaded.toLocaleString()} of
				{backfill.total.toLocaleString()}…
			</p>
		{:else if ready && count === 0}
			<p class="py-10 text-center text-sm text-muted-foreground">
				Nothing to rewind yet — your history starts with your first tracked title.
			</p>
		{:else}
			{#if backfill}
				<p class="text-center text-xs text-muted-foreground" role="status">
					Loading your history — {backfill.loaded.toLocaleString()} of
					{backfill.total.toLocaleString()}…
				</p>
			{/if}
			<Tape length={count} bind:index valueLabel={tapeValue} {tile} />

			<div class="flex flex-wrap items-center justify-between gap-2">
				<p class="text-xs text-muted-foreground">
					Drag, fling, or scroll the tape · ←/→ one event · PageUp/PageDown ten · Home = now, End =
					the start · event {index} of {count}
				</p>
				<Button variant="outline" size="sm" disabled={index >= count} onclick={() => jumpTo(count)}>
					Back to now
				</Button>
			</div>

			<p class="text-xs text-muted-foreground">
				Drag, fling, or scroll the tape · ←/→ one event · PageUp/PageDown ten · Home = now, End =
				the start · event {index} of {count}
			</p>
		{/if}
	</section>

	<p class="px-1 text-sm text-primary empty:hidden" role="status" aria-live="polite">{status}</p>

	{#if ready && count > 0}
		<section class="flex flex-col gap-3 rounded-xl border bg-card p-4">
			<header class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<h2 class="font-serif text-lg font-semibold">
					{selected ? `Event ${shown} of ${count}` : 'The start of your log'}
				</h2>
				<p class="text-xs text-muted-foreground">
					{selected ? momentAt(selected.clientCreatedAt) : 'nothing to rewind past'}
				</p>
			</header>

			{#if selected}
				{@const item = record(selected.entityId)}
				<div class="flex items-start gap-3">
					<div class="w-12 shrink-0">
						<PosterTile
							type={item?.type ?? 'movie'}
							mediaId={selected.entityId}
							posterPath={item?.posterPath ?? null}
							isCustom={item?.source === 'custom'}
							alt={item?.title ?? 'Removed title'}
						/>
					</div>
					<div class="flex min-w-0 flex-1 flex-col gap-0.5">
						<span class="truncate text-sm font-medium">{item?.title ?? 'Removed title'}</span>
						<span class="text-sm text-muted-foreground">{eventSummary(selected)}</span>
						<span class="text-xs text-muted-foreground">
							{eventChanges
								? `Undo restores the title to just before this event · ${eventUndoCount} event${eventUndoCount === 1 ? '' : 's'}`
								: 'Nothing to undo — a later event already covers this one'}
						</span>
					</div>
					<Button
						variant="outline"
						size="sm"
						disabled={busy || !eventChanges}
						onclick={() => eventChanges && restore([eventChanges])}
						aria-label={`Undo ${eventSummary(selected)} on ${item?.title ?? 'this title'}`}
					>
						Undo this event
					</Button>
				</div>
			{/if}

			<p class="text-xs text-muted-foreground">
				{counts.titles}
				{counts.titles === 1 ? 'title' : 'titles'} · {counts.episodes}
				{counts.episodes === 1 ? 'episode' : 'episodes'} watched at this point · {touched}
				{touched === 1 ? 'title' : 'titles'} touched since
			</p>
		</section>

		{#if sinceDiffs.length > 0}
			{@const titles = `${sinceDiffs.length} ${sinceDiffs.length === 1 ? 'title' : 'titles'}`}
			<div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4">
				<div class="flex min-w-0 flex-col gap-0.5">
					<span class="text-sm font-medium">Restore this point</span>
					<span class="text-xs text-muted-foreground">
						Moves {titles} back to how they were at event {shown} of {count} · writes {sinceEventCount}
						events, deletes nothing
					</span>
				</div>
				<AlertDialog.Root>
					<AlertDialog.Trigger class={buttonVariants({ size: 'sm' })} disabled={busy}>
						Restore to this point
					</AlertDialog.Trigger>
					<AlertDialog.Content>
						<AlertDialog.Header>
							<AlertDialog.Title>Rewind {titles}?</AlertDialog.Title>
							<AlertDialog.Description>
								This writes {sinceEventCount} events, moving {titles} back to how they were at event {shown}
								of
								{count}. Nothing is deleted — the changes sync to your other devices like any other
								edit.
							</AlertDialog.Description>
						</AlertDialog.Header>
						<AlertDialog.Footer>
							<AlertDialog.Cancel>Keep as is</AlertDialog.Cancel>
							<Button variant="outline" onclick={() => restore(sinceDiffs)} disabled={busy}>
								Rewind them
							</Button>
						</AlertDialog.Footer>
					</AlertDialog.Content>
				</AlertDialog.Root>
			</div>

			<details class="rounded-xl border bg-card p-4">
				<summary class="cursor-pointer text-sm font-medium">
					Titles that differ · {sinceDiffs.length}
					{sinceDiffs.length === 1 ? 'title' : 'titles'}
				</summary>

				<ul class="flex flex-col divide-y pt-2">
					{#each sinceDiffs as diff (diff.mediaId)}
						{@const item = record(diff.mediaId)}
						<li class="flex items-start gap-3 py-2.5">
							<div class="w-10 shrink-0">
								<PosterTile
									type={item?.type ?? 'movie'}
									mediaId={diff.mediaId}
									posterPath={item?.posterPath ?? null}
									isCustom={item?.source === 'custom'}
									alt={item?.title ?? 'Removed title'}
								/>
							</div>
							<div class="flex min-w-0 flex-1 flex-col gap-0.5">
								<span class="truncate text-sm font-medium">{item?.title ?? 'Removed title'}</span>
								<span class="text-xs text-muted-foreground">{changes(diff).join(' · ')}</span>
							</div>
							<Button
								variant="outline"
								size="sm"
								disabled={busy}
								onclick={() => restore([diff])}
								aria-label={`Rewind ${item?.title ?? 'this title'}`}
							>
								Revert · {compensatingEventCount([diff])} event{compensatingEventCount([diff]) === 1
									? ''
									: 's'}
							</Button>
						</li>
					{/each}
				</ul>
			</details>
		{/if}
	{/if}

	<p class="px-1 text-xs text-muted-foreground">
		The tape is one tile per event — no buckets, no skipped history. Zoom out to sweep, in to land
		on a single episode. Rewind replays this device's copy of the log, so changes made on your other
		devices appear here once they sync.
	</p>
</main>
