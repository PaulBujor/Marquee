import { and, eq, inArray } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { chunkBySize, chunkIds } from '#lib/server/db/chunk.js';
import type { createDb } from '#lib/server/db/index.js';
import {
	apiTokens,
	credits,
	emailChangeTokens,
	episodeWatches,
	episodes,
	events,
	integrationActivity,
	integrationInstances,
	loginTokens,
	media,
	notificationLog,
	passkeyChallenges,
	passkeys,
	people,
	pushSubscriptions,
	seasons,
	sessions,
	sharePreviewWarms,
	syncState,
	tracking,
	users,
	type User
} from '#lib/server/db/schema.js';
import { auditStatement } from '#lib/server/admin/audit.js';

type Db = ReturnType<typeof createDb>;

type Actor = { id: string; email: string };

export type DeleteRefusal = 'self' | 'not-found' | 'last-admin';

export const DELETE_REFUSALS: Record<DeleteRefusal, string> = {
	self: "You can't delete your own account here — use Settings.",
	'not-found': 'That account no longer exists.',
	'last-admin': 'This is the last admin — promote someone else first.'
};

const BATCH_STATEMENTS = 90;

type Statement = BatchItem<'sqlite'>;

/**
 * Every row a user owns, children before parents. Seasons and episodes are keyed by `media_id`, so
 * deleting the media the user owns takes them and its credits with it; catalog rows nobody owns stay.
 */
export async function deleteUserCascade(
	db: Db,
	user: Pick<User, 'id' | 'email'>,
	extraStatements: Statement[] = []
): Promise<void> {
	const mediaIds = (
		await db.select({ id: media.id }).from(media).where(eq(media.ownerUserId, user.id))
	).map((row) => row.id);

	const childStatements: Statement[] = [];
	for (const ids of chunkIds(mediaIds)) {
		childStatements.push(
			db.delete(credits).where(inArray(credits.mediaId, ids)),
			db.delete(episodes).where(inArray(episodes.mediaId, ids)),
			db.delete(seasons).where(inArray(seasons.mediaId, ids))
		);
	}

	const finalStatements: Statement[] = [
		...extraStatements,
		db.delete(emailChangeTokens).where(eq(emailChangeTokens.userId, user.id)),
		db.delete(sessions).where(eq(sessions.userId, user.id)),
		db.delete(passkeys).where(eq(passkeys.userId, user.id)),
		db.delete(passkeyChallenges).where(eq(passkeyChallenges.userId, user.id)),
		db.delete(integrationActivity).where(eq(integrationActivity.userId, user.id)),
		db.delete(integrationInstances).where(eq(integrationInstances.userId, user.id)),
		db.delete(apiTokens).where(eq(apiTokens.userId, user.id)),
		db.delete(loginTokens).where(eq(loginTokens.email, user.email)),
		db.delete(events).where(eq(events.userId, user.id)),
		db.delete(syncState).where(eq(syncState.userId, user.id)),
		db.delete(tracking).where(eq(tracking.userId, user.id)),
		db.delete(episodeWatches).where(eq(episodeWatches.userId, user.id)),
		db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, user.id)),
		db.delete(notificationLog).where(eq(notificationLog.userId, user.id)),
		db.delete(sharePreviewWarms).where(eq(sharePreviewWarms.userId, user.id)),
		db.delete(media).where(eq(media.ownerUserId, user.id)),
		db.delete(people).where(eq(people.ownerUserId, user.id)),
		db.delete(users).where(eq(users.id, user.id))
	];

	// Keep small cascades + extras in a single atomic batch; only split large child-table chunks first.
	if (childStatements.length + finalStatements.length <= BATCH_STATEMENTS) {
		await db.batch([...childStatements, ...finalStatements] as [Statement, ...Statement[]]);
		return;
	}

	for (const batch of chunkBySize(childStatements, BATCH_STATEMENTS)) {
		await db.batch(batch as [Statement, ...Statement[]]);
	}
	await db.batch(finalStatements as [Statement, ...Statement[]]);
}

/**
 * Writes the audit row first: `admin_audit` carries no foreign key, so it has to outlive the account
 * the cascade is about to remove.
 */
export async function deleteUser(
	db: Db,
	actor: Actor,
	targetId: string,
	ip?: string | null
): Promise<{ ok: true; email: string } | { ok: false; refusal: DeleteRefusal }> {
	if (actor.id === targetId) return { ok: false, refusal: 'self' };

	const [target] = await db
		.select({ id: users.id, email: users.email, role: users.role })
		.from(users)
		.where(eq(users.id, targetId))
		.limit(1);

	if (!target) return { ok: false, refusal: 'not-found' };

	if (target.role === 'admin') {
		const admins = await db
			.select({ id: users.id })
			.from(users)
			.where(and(eq(users.role, 'admin'), eq(users.status, 'enabled')));
		if (admins.length <= 1) return { ok: false, refusal: 'last-admin' };
	}

	// Batch the audit insert with the final delete so a cascade failure cannot leave an orphaned audit row.
	await deleteUserCascade(db, target, [
		auditStatement(db, {
			actor,
			action: 'user.purge',
			target: { type: 'user', id: target.id, label: target.email },
			ip
		})
	]);

	return { ok: true, email: target.email };
}
