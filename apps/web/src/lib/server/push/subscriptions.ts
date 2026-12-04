import { and, desc, eq } from 'drizzle-orm';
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

export const pushSubscribeSchema = z.object({
	endpoint: z
		.string()
		.min(1)
		.max(2048)
		.refine((s) => s.startsWith('https://'), 'endpoint must be an https URL'),
	keys: z.object({
		p256dh: z.string().min(1).max(256),
		auth: z.string().min(1).max(256)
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

export async function upsertSubscription(
	db: Db,
	userId: string,
	input: PushSubscribeInput,
	now: Date = new Date()
): Promise<void> {
	await db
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
				userId,
				p256dh: input.keys.p256dh,
				auth: input.keys.auth,
				deviceId: input.deviceId,
				deviceLabel: input.deviceLabel ?? null,
				timezone: input.timezone ?? null,
				lastUsedAt: now
			}
		});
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
