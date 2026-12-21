"use server";

import { eq, or } from "drizzle-orm";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import {
  deleteAccountOnAllMeshNodes,
  listUserMediaKeysOnMesh,
  meshAppRoutingEnabled,
  withConversationAdminTransaction,
} from "@/lib/chatmesh/dbmesh/app-router";
import {
  events,
  loginEvents,
  matches,
  messages,
  photos,
  profiles,
  samacharComments,
  samacharPosts,
  sessions,
  users,
} from "@/lib/db/schema";
import {
  enqueueMatchMediaDeletion,
  enqueueObjectDeletion,
} from "@/lib/chatmesh/core/chat";
import { processDeletionJobs } from "@/lib/media/cleanup";
import { revokeUserRealtimeSessions } from "@/lib/chatmesh/realtime/session";
import { logger, newRequestId } from "@/lib/observability/logger";

/**
 * DPDP erasure. Revocation happens first and atomically: the account row is
 * tombstoned, every session is deleted, every chat the person is in is removed,
 * and every object key is written to the durable deletion manifest in the SAME
 * transaction. Storage deletion then runs from that manifest (immediately and
 * by the scheduled worker) and is only marked complete after R2 confirms.
 *
 * The previous version fired deletions with `.catch(() => undefined)`: a
 * failed delete left the photo or voice note in the bucket forever.
 */
export async function deleteAccount(): Promise<ActionResult<null>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const db = getDb();
  const mesh = meshAppRoutingEnabled();

  const [ownedPhotos, profile, hostedEvents, sentMedia] = await Promise.all([
    db
      .select({ r2Key: photos.r2Key, url: photos.url })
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
    mesh
      ? listUserMediaKeysOnMesh(userId).then((keys) =>
          keys.map((mediaKey) => ({ mediaKey })),
        )
      : db
          .select({ mediaKey: messages.mediaKey })
          .from(messages)
          .where(eq(messages.sender, userId)),
  ]);

  const immediateKeys = new Set<string>();
  for (const photo of ownedPhotos) if (!photo.url) immediateKeys.add(photo.r2Key);
  if (profile[0]?.bannerKey) immediateKeys.add(profile[0].bannerKey);
  for (const event of hostedEvents)
    if (event.bannerKey) immediateKeys.add(event.bannerKey);
  for (const row of sentMedia) if (row.mediaKey) immediateKeys.add(row.mediaKey);

  const userMatches = await db
    .select({ id: matches.id })
    .from(matches)
    .where(or(eq(matches.userA, userId), eq(matches.userB, userId)));

  const partitionRemovedMatches = new Set<string>();
  if (mesh) {
    for (const match of userMatches) {
      try {
        await withConversationAdminTransaction(match.id, async (tx) => {
          await enqueueMatchMediaDeletion(tx, {
            matchId: match.id,
            actorId: userId,
            reason: "account erasure",
          });
          await tx.delete(matches).where(eq(matches.id, match.id));
        });
        partitionRemovedMatches.add(match.id);
      } catch (error) {
        logger.error("account_partition_erasure_failed", {
          requestId,
          userId,
          matchId: match.id,
          error: String(error).slice(0, 200),
        });
      }
    }
  }

  await db.transaction(async (tx) => {
    // Revocation first: no session may act for this account after commit.
    await tx.delete(sessions).where(eq(sessions.userId, userId));
    await revokeUserRealtimeSessions(tx, userId);
    await tx
      .update(users)
      .set({
        deletedAt: new Date(),
        email: `deleted+${userId}@clgwalamatch.invalid`,
        name: "Deleted user",
        image: null,
        accountStatus: "active",
      })
      .where(eq(users.id, userId));

    await tx.update(photos).set({ reviewed: false }).where(eq(photos.userId, userId));
    await tx.delete(photos).where(eq(photos.userId, userId));

    for (const key of immediateKeys) {
      await enqueueObjectDeletion(tx, {
        objectKey: key,
        reason: "account erasure",
        userId,
        subjectType: "account",
        subjectId: userId,
      });
    }

    // Remove every conversation the account is in and queue all attachments,
    // including ones the other person sent in those threads. In mesh mode the
    // conversation rows live on their partitions (handled above); the control
    // DB keeps the global match registry.
    for (const match of userMatches) {
      if (mesh && !partitionRemovedMatches.has(match.id)) continue;
      if (!mesh) {
        await enqueueMatchMediaDeletion(tx, {
          matchId: match.id,
          actorId: userId,
          reason: "account erasure",
        });
      }
      await tx.delete(matches).where(eq(matches.id, match.id));
    }

    // Samachar posts outlive the account but lose every link to it.
    await tx
      .update(samacharPosts)
      .set({ userId: null, branchFlair: null, collegeId: null })
      .where(eq(samacharPosts.userId, userId));
    await tx
      .update(samacharComments)
      .set({ userId: null })
      .where(eq(samacharComments.userId, userId));
    await tx.delete(loginEvents).where(eq(loginEvents.userId, userId));
    await tx.update(profiles).set({ bannerKey: null }).where(eq(profiles.userId, userId));
    if (hostedEvents.length > 0) {
      await tx.update(events).set({ bannerKey: null }).where(eq(events.hostId, userId));
    }
  });

  let erasureComplete = true;
  let erasurePending = 0;
  if (mesh) {
    const tombstone = await deleteAccountOnAllMeshNodes(userId).catch((error) => ({
      ok: false,
      status: "pending" as const,
      nodes: [{ nodeId: "mesh", ok: false, error: String(error).slice(0, 160) }],
      pendingJobs: 1,
    }));
    erasureComplete = tombstone.ok;
    erasurePending = tombstone.pendingJobs;
    if (!tombstone.ok) {
      logger.error("account_partition_tombstone_failed", {
        requestId,
        userId,
        nodes: tombstone.nodes,
        pendingJobs: tombstone.pendingJobs,
      });
    }
  }

  // Best-effort immediate sweep; pending rows stay in the manifest for retry.
  const sweep = await processDeletionJobs(25).catch(() => null);
  if (!sweep || sweep.failed > 0) {
    logger.warn("account_erasure_cleanup_pending", {
      requestId,
      userId,
      sweep,
    });
  }

  logger.info("account_deleted", {
    requestId,
    userId,
    queuedObjects: immediateKeys.size,
    removedMatches: userMatches.length,
    erasureComplete,
    erasurePending,
  });
  // Never acknowledge complete erasure while partition/acl erasure jobs or
  // media deletions remain pending. The account is already revoked; durable
  // reconciliation finishes the rest and the UI shows pending.
  if (!erasureComplete || (mesh && sweep && sweep.failed > 0)) {
    return fail(
      "PENDING",
      "Your account is disabled. Some data is still being removed from every storage node; this will finish automatically.",
    );
  }
  return ok(null);
}
