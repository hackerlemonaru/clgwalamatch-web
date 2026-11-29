"use server";

import { eq } from "drizzle-orm";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import {
  events,
  loginEvents,
  messages,
  photos,
  profiles,
  samacharComments,
  samacharPosts,
  sessions,
  users,
} from "@/lib/db/schema";
import { logger, newRequestId } from "@/lib/observability/logger";
import { deleteObject } from "@/lib/storage/r2";

/**
 * DPDP erasure. Immediate effect: the row is soft-deleted, every photo is
 * un-reviewed (so discovery drops the profile) and the session cookie is
 * cleared. The hard purge of rows is a cron job, documented in DEPLOY.md.
 *
 * Erasure means the *objects*, not just the columns. The first version nulled
 * `messages.media_key` and left the file in the bucket, and never looked at the
 * profile banner, hosted event posters or the sign-in log at all. Everything a
 * person uploaded or that was collected about them is enumerated here, before
 * the transaction, and deleted from R2 afterwards — fault-tolerant, because a
 * missing object must not fail the account deletion.
 */
export async function deleteAccount(): Promise<ActionResult<null>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const db = getDb();

  const [ownedPhotos, profile, hostedEvents, sentMedia] = await Promise.all([
    db
      .select({ id: photos.id, r2Key: photos.r2Key, url: photos.url })
      .from(photos)
      .where(eq(photos.userId, userId)),
    db
      .select({ bannerKey: profiles.bannerKey })
      .from(profiles)
      .where(eq(profiles.userId, userId))
      .limit(1),
    db
      .select({ bannerKey: events.bannerKey })
      .from(events)
      .where(eq(events.hostId, userId)),
    db
      .select({ mediaKey: messages.mediaKey })
      .from(messages)
      .where(eq(messages.sender, userId)),
  ]);

  const objectKeys = [
    ...ownedPhotos.filter((photo) => !photo.url).map((photo) => photo.r2Key),
    ...(profile[0]?.bannerKey ? [profile[0].bannerKey] : []),
    ...hostedEvents
      .map((event) => event.bannerKey)
      .filter((key): key is string => Boolean(key)),
    ...sentMedia.map((row) => row.mediaKey).filter((key): key is string => Boolean(key)),
  ];

  await db.transaction(async (tx) => {
    await tx.update(photos).set({ reviewed: false }).where(eq(photos.userId, userId));
    await tx
      .update(users)
      .set({ deletedAt: new Date(), email: `deleted+${userId}@clgwalamatch.invalid` })
      .where(eq(users.id, userId));
    await tx.delete(photos).where(eq(photos.userId, userId));
    // Samachar posts outlive the account but lose every link to it.
    await tx
      .update(samacharPosts)
      .set({ userId: null, branchFlair: null, collegeId: null })
      .where(eq(samacharPosts.userId, userId));
    await tx
      .update(samacharComments)
      .set({ userId: null })
      .where(eq(samacharComments.userId, userId));
    // The sign-in log is personal data with a purpose that ends with the
    // account; it is not moderation history, so it goes now, not at purge time.
    await tx.delete(loginEvents).where(eq(loginEvents.userId, userId));
    // Sessions are revoked immediately rather than left to expire in 30 days.
    await tx.delete(sessions).where(eq(sessions.userId, userId));
    // Columns that hold keys to objects this account owned.
    await tx.update(profiles).set({ bannerKey: null }).where(eq(profiles.userId, userId));
    if (hostedEvents.length > 0) {
      await tx.update(events).set({ bannerKey: null }).where(eq(events.hostId, userId));
    }
  });

  await Promise.all(objectKeys.map((key) => deleteObject(key).catch(() => undefined)));

  logger.info("account_deleted", { requestId, userId, objects: objectKeys.length });
  return ok(null);
}
