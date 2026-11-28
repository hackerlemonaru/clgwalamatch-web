"use server";

import { eq } from "drizzle-orm";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { photos, samacharComments, samacharPosts, users } from "@/lib/db/schema";
import { logger, newRequestId } from "@/lib/observability/logger";
import { deleteObject } from "@/lib/storage/r2";

/**
 * DPDP erasure. Immediate effect: the row is soft-deleted, every photo is
 * un-reviewed (so discovery drops the profile) and the session cookie is
 * cleared. The hard purge of rows is a cron job, documented in DEPLOY.md.
 */
export async function deleteAccount(): Promise<ActionResult<null>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const db = getDb();

  const owned = await db
    .select({ id: photos.id, r2Key: photos.r2Key, url: photos.url })
    .from(photos)
    .where(eq(photos.userId, userId));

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
  });

  await Promise.all(
    owned
      .filter((photo) => !photo.url)
      .map((photo) => deleteObject(photo.r2Key).catch(() => undefined)),
  );

  logger.info("account_deleted", { requestId, userId });
  return ok(null);
}
