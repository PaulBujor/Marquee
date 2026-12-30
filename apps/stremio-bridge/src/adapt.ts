/**
 * Marquee's library, restated in Stremio's vocabulary.
 *
 * The merge works on `MarqueeTitle`, keyed by IMDb id because that is the only address Stremio has.
 * A title with no alias cannot be addressed there at all, so it is skipped and counted rather than
 * given an invented id — and "not told" is never read as "nothing watched".
 */
import type { LibraryEntry } from './marquee';
import type { MarqueeTitle } from './reconcile';

export interface AdaptedLibrary {
	titles: MarqueeTitle[];
	/** Entries the merge never saw, by why: a skipped title is a fact the status record reports. */
	skipped: {
		/** No IMDb alias, so Stremio cannot address the title by anything else. */
		noImdbId: number;
		/** A show whose entry carried no episode state, so its watched set is unknown, not empty. */
		noEpisodeState: number;
	};
}

function isoFromMs(ms: number | undefined): string | undefined {
	return typeof ms === 'number' && Number.isFinite(ms) && ms > 0
		? new Date(ms).toISOString()
		: undefined;
}

export function adaptEntries(entries: LibraryEntry[]): AdaptedLibrary {
	const adapted: AdaptedLibrary = {
		titles: [],
		skipped: { noImdbId: 0, noEpisodeState: 0 }
	};

	for (const entry of entries) {
		const { imdbId } = entry;
		if (imdbId === null) {
			adapted.skipped.noImdbId += 1;
			continue;
		}

		const removed = entry.tracking.removed;
		const addedAt = isoFromMs(entry.tracking.addedAt);

		if (entry.media.type === 'movie') {
			// A movie has no per-episode rows: its single bit is Stremio's watched bit, and Marquee's
			// only expression of that is the completed status.
			const lastWatchedAt =
				entry.tracking.status === 'completed'
					? isoFromMs(entry.tracking.statusUpdatedAt)
					: undefined;
			adapted.titles.push({
				id: imdbId,
				type: 'movie',
				removed,
				watched: entry.tracking.status === 'completed' ? [imdbId] : [],
				...(addedAt ? { addedAt } : {}),
				...(lastWatchedAt ? { lastWatchedAt } : {})
			});
			continue;
		}

		if (entry.episodes === null) {
			// An empty set would mean "Marquee has watched none of this", and the merge takes that at
			// face value — the progress Marquee does hold would never reach Stremio.
			adapted.skipped.noEpisodeState += 1;
			continue;
		}

		let latestWatchedMs: number | undefined;
		const watched: string[] = [];
		for (const episode of entry.episodes) {
			if (!episode.watched) continue;
			watched.push(`${imdbId}:${episode.season}:${episode.episode}`);
			if (
				typeof episode.updatedAt === 'number' &&
				Number.isFinite(episode.updatedAt) &&
				episode.updatedAt > 0 &&
				(latestWatchedMs === undefined || episode.updatedAt > latestWatchedMs)
			) {
				latestWatchedMs = episode.updatedAt;
			}
		}
		const lastWatchedAt = isoFromMs(latestWatchedMs);

		adapted.titles.push({
			id: imdbId,
			type: 'show',
			removed,
			watched,
			...(addedAt ? { addedAt } : {}),
			...(lastWatchedAt ? { lastWatchedAt } : {})
		});
	}

	return adapted;
}
