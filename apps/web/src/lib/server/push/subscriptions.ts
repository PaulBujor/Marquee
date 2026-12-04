import { and, count, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { pushSubscriptions } from '#lib/server/db/schema.js';
import type { createDb } from '#lib/server/db/index.js';

type Db = ReturnType<typeof createDb>;

function isValidIanaTimeZone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat(undefined, { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

export const PUSH_SUBSCRIPTIONS_MAX = 20;

const EXACT_PUSH_HOSTS = new Set(['fcm.googleapis.com', 'android.googleapis.com']);
const PUSH_HOST_SUFFIXES = [
	'.push.services.mozilla.com',
	'.push.apple.com',
	'.notify.windows.com',
	'.push.samsungosp.com'
];

function isAllowedPushEndpoint(raw: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return false;
	}
	if (parsed.protocol !== 'https:') return false;
	if (parsed.username !== '' || parsed.password !== '') return false;
	if (parsed.port !== '') return false;
	const host = parsed.hostname.toLowerCase();
	return EXACT_PUSH_HOSTS.has(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
}

function decodeBase64Url(value: string): Uint8Array | null {
	if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
	const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
	const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
	try {
		const bin = atob(padded);
		const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		return bytes;
	} catch {
		return null;
	}
}

function isValidP256dh(value: string): boolean {
	const bytes = decodeBase64Url(value);
	return bytes !== null && bytes.length === 65 && bytes[0] === 0x04;
}

function isValidAuthSecret(value: string): boolean {
	const bytes = decodeBase64Url(value);
	return bytes !== null && bytes.length === 16;
}

export const pushSubscribeSchema = z.object({
	endpoint: z
		.string()
		.min(1)
		.max(2048)
		.refine(isAllowedPushEndpoint, 'endpoint must be a supported https push service URL'),
	keys: z.object({
		p256dh: z.string().min(1).max(256).refine(isValidP256dh, 'p256dh must be a 65-byte P-256 key'),
		auth: z.string().min(1).max(256).refine(isValidAuthSecret, 'auth must be a 16-byte secret')
	}),
	deviceId: z.string().min(1).max(128),
	deviceLabel: z.string().max(120).optional(),
	timezone: z
		.string()
		.min(1)
		.max(64)
		.refine(isValidIanaTimeZone, 'timezone must be a valid IANA time zone')
		.optional()
});

export type PushSubscribeInput = z.infer<typeof pushSubscribeSchema>;

export type UpsertSubscriptionResult = { ok: true } | { ok: false; reason: 'limit' | 'conflict' };

export async function upsertSubscription(
	db: Db,
	userId: string,
	input: PushSubscribeInput,
	now: Date = new Date()
): Promise<UpsertSubscriptionResult> {
	const [existing] = await db
		.select({ userId: pushSubscriptions.userId })
		.from(pushSubscriptions)
		.where(eq(pushSubscriptions.endpoint, input.endpoint))
		.limit(1);
	if (existing && existing.userId !== userId) {
		return { ok: false, reason: 'conflict' };
	}
	if (!existing) {
		const [row] = await db
			.select({ total: count() })
			.from(pushSubscriptions)
			.where(eq(pushSubscriptions.userId, userId));
		if ((row?.total ?? 0) >= PUSH_SUBSCRIPTIONS_MAX) {
			return { ok: false, reason: 'limit' };
		}
	}

	const saved = await db
		.insert(pushSubscriptions)
		.values({
			userId,
			endpoint: input.endpoint,
			p256dh: input.keys.p256dh,
			auth: input.keys.auth,
			deviceId: input.deviceId,
			deviceLabel: input.deviceLabel ?? null,
			timezone: input.timezone ?? null,
			createdAt: now,
			lastUsedAt: now
		})
		.onConflictDoUpdate({
			target: pushSubscriptions.endpoint,
			set: {
				p256dh: input.keys.p256dh,
				auth: input.keys.auth,
				deviceId: input.deviceId,
				deviceLabel: input.deviceLabel ?? null,
				timezone: input.timezone ?? null,
				lastUsedAt: now
			},
			setWhere: eq(pushSubscriptions.userId, userId)
		})
		.returning({ id: pushSubscriptions.id });

	return saved.length > 0 ? { ok: true } : { ok: false, reason: 'conflict' };
}

/** A subscription as shown in the settings device list (timestamps as epoch ms for the client). */
export interface SubscriptionListItem {
	id: string;
	deviceLabel: string | null;
	endpoint: string;
	createdAt: number;
	lastUsedAt: number;
}

export async function listSubscriptions(db: Db, userId: string): Promise<SubscriptionListItem[]> {
	const rows = await db
		.select({
			id: pushSubscriptions.id,
			deviceLabel: pushSubscriptions.deviceLabel,
			endpoint: pushSubscriptions.endpoint,
			createdAt: pushSubscriptions.createdAt,
			lastUsedAt: pushSubscriptions.lastUsedAt
		})
		.from(pushSubscriptions)
		.where(eq(pushSubscriptions.userId, userId))
		.orderBy(desc(pushSubscriptions.lastUsedAt));
	return rows.map((r) => ({
		...r,
		createdAt: r.createdAt.getTime(),
		lastUsedAt: r.lastUsedAt.getTime()
	}));
}

// Scoped to `userId` so a caller can never remove another account's device.
export async function deleteSubscription(db: Db, userId: string, id: string): Promise<boolean> {
	const deleted = await db
		.delete(pushSubscriptions)
		.where(and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.userId, userId)))
		.returning({ id: pushSubscriptions.id });
	return deleted.length > 0;
}
