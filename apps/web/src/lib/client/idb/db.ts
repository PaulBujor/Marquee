import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { reportClientError } from '#lib/client/report-error.js';
import type {
	EventEnvelope,
	HydratableProvider,
	MediaCredit,
	MediaEpisode,
	MediaRecord,
	MediaSeason,
	TrackingStatus
} from '#lib/sync/events.js';

/** `0 | 1`, not a boolean: `by_synced` indexes it, and IndexedDB keys can't be booleans. */
export interface OutboxEvent extends EventEnvelope {
	synced: 0 | 1;
}

export type MediaScalars = Omit<MediaRecord, 'seasons' | 'episodes' | 'credits'>;

/** `updatedAt` is the LWW clock (epoch ms). */
export interface ClientMedia extends MediaScalars {
	updatedAt: number;
	/** Custom media only; cleared once the media channel reports the record stored. */
	pendingPush?: 0 | 1;
	/**
	 * The LWW clock the server compares two devices' edits by — unlike `updatedAt` it must move only
	 * when the *user* changes something, not on a channel pull.
	 */
	editedAt?: number;
}

/** `id` = `${mediaId}::s{seasonNumber}`. */
export interface ClientSeason extends MediaSeason {
	id: string;
	mediaId: string;
}

/** `id` = `${mediaId}::s{S}e{E}`. A null `airDate` is absent from the `by_airDate` index. */
export interface ClientEpisode extends MediaEpisode {
	id: string;
	mediaId: string;
}

/**
 * `id` = `${mediaId}::{role}::{personId}` — the server's uniqueness flattened into a key; `by_person`
 * serves the reverse lookup offline.
 */
export interface ClientCredit extends MediaCredit {
	id: string;
	mediaId: string;
}

/** Single-user client, so keyed by `mediaId`. Per-field LWW clocks. */
export interface ClientTracking {
	mediaId: string;
	status: TrackingStatus;
	favorite: boolean;
	/** 1–5; null = unrated. */
	rating: number | null;
	removed: boolean;
	statusUpdatedAt: number;
	favoriteUpdatedAt: number;
	ratingUpdatedAt: number;
	removedUpdatedAt: number;
	addedAt: number;
}

/**
 * Client-only: the server stores the `media.*` events but materializes nothing from them (see
 * `server/sync/projection.ts`). Per-field LWW clocks, so a link and a dismissal merge independently.
 */
export interface ClientMediaLink {
	mediaId: string;
	/** Our media id for the matched title, or null when only a dismissal has been recorded. */
	targetId: string | null;
	provider: HydratableProvider | null;
	externalId: string | null;
	declined: boolean;
	linkedUpdatedAt: number;
	declinedUpdatedAt: number;
}

/** `id` = `${mediaId}::s{S}e{E}`. */
export interface ClientEpisodeWatch {
	id: string;
	mediaId: string;
	season: number;
	episode: number;
	watched: boolean;
	updatedAt: number;
}

export interface MediaImages {
	id: string;
	poster: Blob | null;
	backdrop: Blob | null;
	posterPath?: string | null;
	backdropPath?: string | null;
	updatedAt: number;
}

/**
 * Where the backfill of the pulled log got to: `cursor` is the server sequence reached, `done` is set
 * once the log was drained — so an interrupted run resumes instead of restarting.
 */
export interface HistoryBackfill {
	cursor: number;
	done: boolean;
}

export interface MetaValues {
	deviceId: string;
	cursor: number;
	/** Epoch ms. */
	lastSyncAt: number;
	/** Epoch ms; lets the cadence survive a PWA relaunch. */
	lastFullMediaCheck: number;
	/** One-time fill of the local log from the account's server-side history. */
	historyBackfill: HistoryBackfill;
	recentSearches: string[];
}
export type MetaKey = keyof MetaValues;
export type MetaEntry = { [K in MetaKey]: { key: K; value: MetaValues[K] } }[MetaKey];

export interface MarqueeDB extends DBSchema {
	events: {
		key: string;
		value: OutboxEvent;
		/**
		 * `by_time` and `by_entity_time` are compound so a key carries its tiebreak: the log's order is
		 * `(clientCreatedAt, id)`, and two events in the same millisecond must page and seek exactly.
		 */
		indexes: {
			by_synced: number;
			by_clientCreatedAt: number;
			by_time: [number, string];
			by_entity_time: [string, number];
		};
	};
	tracking: { key: string; value: ClientTracking; indexes: { by_status: string } };
	media: { key: string; value: ClientMedia };
	seasons: { key: string; value: ClientSeason; indexes: { by_media: string } };
	episodes: {
		key: string;
		value: ClientEpisode;
		indexes: { by_media: string; by_airDate: string };
	};
	credits: {
		key: string;
		value: ClientCredit;
		indexes: { by_media: string; by_person: string };
	};
	mediaImages: { key: string; value: MediaImages };
	mediaLinks: { key: string; value: ClientMediaLink };
	episodeWatches: { key: string; value: ClientEpisodeWatch; indexes: { by_media: string } };
	meta: { key: MetaKey; value: MetaEntry };
}

export type MarqueeDatabase = IDBPDatabase<MarqueeDB>;

const DB_NAME = 'marquee';
const DB_VERSION = 6;

/** Every index the events store carries, added to an existing store as well as a new one. */
const EVENT_INDEXES: [string, string | string[]][] = [
	['by_synced', 'synced'],
	['by_clientCreatedAt', 'clientCreatedAt'],
	['by_time', ['clientCreatedAt', 'id']],
	['by_entity_time', ['entityId', 'clientCreatedAt']]
];

interface IndexableStore {
	indexNames: DOMStringList;
	createIndex(name: string, keyPath: string | string[]): void;
}

function ensureEventIndexes(store: IndexableStore): void {
	for (const [name, keyPath] of EVENT_INDEXES) {
		if (!store.indexNames.contains(name)) store.createIndex(name, keyPath);
	}
}

let dbPromise: Promise<MarqueeDatabase> | null = null;
let activeUserId: string | null = null;
let dbChannel: BroadcastChannel | null = null;

function getDbChannel(): BroadcastChannel | null {
	if (typeof BroadcastChannel === 'undefined') return null;
	if (!dbChannel) {
		dbChannel = new BroadcastChannel('marquee-db-lifecycle');
		dbChannel.addEventListener('message', (event: MessageEvent) => {
			const data = event.data as { type?: unknown; name?: unknown } | null;
			if (data?.type !== 'CLOSE_DB' || typeof data.name !== 'string') return;
			if (activeUserId && `${DB_NAME}-${activeUserId}` === data.name && dbPromise) {
				void dbPromise.then((db) => db.close()).catch(() => {});
				dbPromise = null;
			}
		});
	}
	return dbChannel;
}

/**
 * Per-user database (`marquee-<userId>`), so switching accounts opens a *different* database — the
 * prior user's data is never cleared or exposed to another account.
 */
export function setActiveUser(userId: string | null): void {
	if (userId === activeUserId) return;
	activeUserId = userId;
	if (userId) getDbChannel();
	// Close the outgoing connection before dropping the handle: leaving it open pins this user's
	// database, so a later wipe of it can be blocked (`deleteDatabase` fires `onblocked`) while the
	// reset still reports success. Same treatment as the `blocking()` handler below.
	void dbPromise?.then((db) => db.close()).catch(() => {});
	dbPromise = null; // the next openDb opens the new user's database
}

/** Caller must flush pending events first — unsynced edits are lost. No-op when no user is active. */
export async function wipeLocalData(): Promise<void> {
	if (!activeUserId || typeof indexedDB === 'undefined') return;
	const name = `${DB_NAME}-${activeUserId}`;
	if (dbPromise) {
		const db = await dbPromise.catch(() => null);
		db?.close();
		dbPromise = null;
	}
	const channel = getDbChannel();
	if (channel) {
		channel.postMessage({ type: 'CLOSE_DB', name });
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	await new Promise<void>((resolve, reject) => {
		let settled = false;
		let blockedTimer: ReturnType<typeof setTimeout> | null = null;
		const finish = (cb: () => void) => {
			if (settled) return;
			settled = true;
			if (blockedTimer) clearTimeout(blockedTimer);
			cb();
		};
		const req = indexedDB.deleteDatabase(name);
		req.onsuccess = () => finish(resolve);
		req.onerror = () => finish(() => reject(req.error));
		// Give sibling tabs a brief window to close after BroadcastChannel notification before returning.
		req.onblocked = () => {
			blockedTimer = setTimeout(() => finish(resolve), 250);
		};
	});
}

export function openDb(): Promise<MarqueeDatabase> {
	if (!activeUserId) {
		return Promise.reject(new Error('openDb: no active user — call setActiveUser() first'));
	}
	if (!dbPromise) {
		dbPromise = openDB<MarqueeDB>(`${DB_NAME}-${activeUserId}`, DB_VERSION, {
			upgrade(db, _oldVersion, _newVersion, transaction) {
				// Indexes are added to the store an older database already has, not just to a new one.
				ensureEventIndexes(
					db.objectStoreNames.contains('events')
						? transaction.objectStore('events')
						: db.createObjectStore('events', { keyPath: 'id' })
				);
				if (!db.objectStoreNames.contains('tracking')) {
					const tracking = db.createObjectStore('tracking', { keyPath: 'mediaId' });
					tracking.createIndex('by_status', 'status');
				}
				if (!db.objectStoreNames.contains('media'))
					db.createObjectStore('media', { keyPath: 'id' });
				if (!db.objectStoreNames.contains('seasons')) {
					const seasons = db.createObjectStore('seasons', { keyPath: 'id' });
					seasons.createIndex('by_media', 'mediaId');
				}
				if (!db.objectStoreNames.contains('episodes')) {
					const episodes = db.createObjectStore('episodes', { keyPath: 'id' });
					episodes.createIndex('by_media', 'mediaId');
					episodes.createIndex('by_airDate', 'airDate');
				}
				if (!db.objectStoreNames.contains('credits')) {
					const credits = db.createObjectStore('credits', { keyPath: 'id' });
					credits.createIndex('by_media', 'mediaId');
					credits.createIndex('by_person', 'personId');
				}
				if (!db.objectStoreNames.contains('mediaImages'))
					db.createObjectStore('mediaImages', { keyPath: 'id' });
				if (!db.objectStoreNames.contains('mediaLinks'))
					db.createObjectStore('mediaLinks', { keyPath: 'mediaId' });
				if (!db.objectStoreNames.contains('episodeWatches')) {
					const episodeWatches = db.createObjectStore('episodeWatches', { keyPath: 'id' });
					episodeWatches.createIndex('by_media', 'mediaId');
				}
				// Drop the superseded `upcoming` store (v2); cast because it's no longer typed.
				const legacy = db as unknown as IDBPDatabase;
				if (legacy.objectStoreNames.contains('upcoming')) legacy.deleteObjectStore('upcoming');
				if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
			},
			/**
			 * Without this the open **hangs forever** — no error, no rejection — and every read and
			 * write behind it hangs with it, which surfaces as the app silently doing nothing.
			 */
			blocked(currentVersion, blockedVersion) {
				reportClientError({
					message: `idb: upgrade to v${blockedVersion} blocked by a tab holding v${currentVersion}`,
					source: 'idb-blocked',
					at: Date.now()
				});
			},
			/** This tab holds an old version: close so the other can upgrade — it's superseded anyway. */
			blocking() {
				void dbPromise?.then((db) => db.close()).catch(() => {});
				dbPromise = null;
			},
			/** The browser evicted the connection (storage pressure, or the tab was backgrounded out). */
			terminated() {
				dbPromise = null;
			}
		});
		// A failed open must not be cached as a permanently-rejected promise: every later call would
		// reuse the rejection and the store would stay dead for the life of the page.
		dbPromise.catch(() => {
			dbPromise = null;
		});
	}
	return dbPromise;
}
