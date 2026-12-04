/**
 * Reads an untrusted export file into a typed document — the client half of validate-on-both-sides.
 * Its job is a clear rejection reason before anything is written, *not* security: every event
 * import seeds is re-validated server-side by `eventEnvelopeSchema`.
 */
import { z } from 'zod';
import {
	CREDIT_ROLES,
	MEDIA_PROVIDERS,
	MEDIA_SOURCES,
	TRACKING_STATUSES
} from '#lib/sync/events.js';
import {
	CUSTOM_MAX_CREDITS,
	CUSTOM_MAX_EPISODES_PER_SEASON,
	CUSTOM_MAX_EPISODES_TOTAL,
	CUSTOM_MAX_SEASONS,
	CUSTOM_MAX_YEAR,
	CUSTOM_MIN_YEAR,
	CUSTOM_NAME_MAX,
	CUSTOM_OVERVIEW_MAX,
	CUSTOM_TITLE_MAX
} from '#lib/validation/custom-media.js';
import { EXPORT_FORMAT, EXPORT_SCHEMA_VERSION, type MarqueeExport } from './schema';

/** Why a file couldn't be read, mapped to a message in the UI. */
export type ParseFailure =
	'not_json' | 'wrong_format' | 'unsupported_version' | 'invalid' | 'too_large';

export type ParseResult = { ok: true; doc: MarqueeExport } | { ok: false; reason: ParseFailure };

export const IMPORT_MAX_TITLES = 10_000;
export const IMPORT_MAX_EPISODES_PER_TITLE = 5_000;

// Season may be 0 (Specials); the episode within it is 1-based — matching the event schema.
const episodeSchema = z.object({
	season: z.number().int().nonnegative(),
	episode: z.number().int().positive(),
	watchedAt: z.string().min(1)
});

// Metadata fields are nullable as a group: an entry exported before its media row synced carries
// only an id. Rejecting those would discard the user's data on the way back in.
const titleSchema = z
	.object({
		mediaId: z.string().min(1),
		provider: z.enum(MEDIA_PROVIDERS).nullable(),
		externalId: z.string().min(1).nullable(),
		type: z.enum(['movie', 'show']).nullable(),
		title: z.string().nullable(),
		year: z.number().int().nullable(),
		// v2 additions, optional so a v1 file still reads (see EXPORT_SCHEMA_VERSION).
		source: z.enum(MEDIA_SOURCES).nullable().optional(),
		overview: z.string().max(CUSTOM_OVERVIEW_MAX).nullable().optional(),
		// Bounded to the same limits the authoring schema enforces. An import file is untrusted input,
		// and `planImport` fans `episodeCount` out into one object per episode *while the user is still
		// deciding whether to import* — an unbounded count freezes the tab on file selection alone. An
		// unbounded overview is quieter but never heals: it writes locally, then fails the push schema on
		// every sync cycle forever.
		seasons: z
			.array(
				z.object({
					seasonNumber: z.number().int().min(1).max(CUSTOM_MAX_SEASONS),
					episodeCount: z.number().int().nonnegative().max(CUSTOM_MAX_EPISODES_PER_SEASON)
				})
			)
			.max(CUSTOM_MAX_SEASONS)
			.nullable()
			.optional(),
		credits: z
			.array(
				z.object({
					role: z.enum(CREDIT_ROLES),
					name: z.string().min(1).max(CUSTOM_NAME_MAX),
					character: z.string().max(CUSTOM_NAME_MAX).nullable().optional(),
					externalId: z
						.string()
						.regex(/^person\/\d{1,12}$/)
						.nullable()
						.optional()
				})
			)
			.max(CUSTOM_MAX_CREDITS)
			.nullable()
			.optional(),
		status: z.enum(TRACKING_STATUSES),
		favorite: z.boolean(),
		rating: z.number().int().min(1).max(5).nullable(),
		addedAt: z.string().min(1),
		statusChangedAt: z.string().min(1),
		watchedEpisodes: z.array(episodeSchema).max(IMPORT_MAX_EPISODES_PER_TITLE)
	})
	.superRefine((t, ctx) => {
		if (t.source !== 'custom') return;
		const trimmedTitle = t.title?.trim() ?? '';
		if (trimmedTitle.length === 0 || trimmedTitle.length > CUSTOM_TITLE_MAX) {
			ctx.addIssue({ code: 'custom', message: 'Custom entry requires a valid title.' });
		}
		if (t.year !== null && (t.year < CUSTOM_MIN_YEAR || t.year > CUSTOM_MAX_YEAR)) {
			ctx.addIssue({ code: 'custom', message: 'Custom entry year is out of range.' });
		}
		if (t.seasons) {
			const seenSeasons = new Set<number>();
			let totalEp = 0;
			for (const s of t.seasons) {
				if (seenSeasons.has(s.seasonNumber)) {
					ctx.addIssue({ code: 'custom', message: 'Duplicate custom season number.' });
					break;
				}
				seenSeasons.add(s.seasonNumber);
				totalEp += s.episodeCount;
			}
			if (totalEp > CUSTOM_MAX_EPISODES_TOTAL) {
				ctx.addIssue({ code: 'custom', message: 'Too many episodes in custom show.' });
			}
		}
		if (t.credits) {
			const seenCredits = new Set<string>();
			for (const c of t.credits) {
				const name = c.name.trim().toLowerCase();
				if (name.length === 0) {
					ctx.addIssue({ code: 'custom', message: 'Custom credit name cannot be blank.' });
					break;
				}
				const key = `${c.role}:${name}`;
				if (seenCredits.has(key)) {
					ctx.addIssue({ code: 'custom', message: 'Duplicate custom credit.' });
					break;
				}
				seenCredits.add(key);
			}
		}
	});

/** Non-strict: an older client reads a newer file as long as the fields it knows about are intact. */
const documentSchema = z.object({
	format: z.literal(EXPORT_FORMAT),
	schemaVersion: z.number().int().positive(),
	exportedAt: z.string(),
	titleCount: z.number().int().nonnegative(),
	titles: z.array(titleSchema).max(IMPORT_MAX_TITLES)
});

/** Parse export file text, returning either the typed document or why it was rejected. */
export function parseExport(text: string): ParseResult {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { ok: false, reason: 'not_json' };
	}

	// Check the discriminator before the full schema, so picking the wrong file reads as
	// "that isn't a Marquee export" rather than a list of missing fields.
	if (
		typeof raw !== 'object' ||
		raw === null ||
		(raw as { format?: unknown }).format !== EXPORT_FORMAT
	) {
		return { ok: false, reason: 'wrong_format' };
	}
	if (Number((raw as { schemaVersion?: unknown }).schemaVersion) > EXPORT_SCHEMA_VERSION) {
		return { ok: false, reason: 'unsupported_version' };
	}

	const parsed = documentSchema.safeParse(raw);
	if (!parsed.success) return { ok: false, reason: 'invalid' };
	return { ok: true, doc: parsed.data as MarqueeExport };
}
