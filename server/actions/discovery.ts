"use server";

import { and, asc, eq, inArray, or } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { blocks, likes, matches, passes, reports, users } from "@/lib/db/schema";
import { payloadHash } from "@/lib/chatmesh/contracts";
import { enqueueMatchMediaDeletion, ensureConversation } from "@/lib/chatmesh/core/chat";
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  releaseIdempotencyKey,
} from "@/lib/idempotency";
import { processDeletionJobs } from "@/lib/media/cleanup";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import {
  meshAppRoutingEnabled,
  provisionConversation,
  syncBlockPair,
  withConversationAdminTransaction,
} from "@/lib/chatmesh/dbmesh/app-router";

import { discoverBatch, loadViewer, type DiscoveryPage } from "@/lib/matching/discovery";

/** Next batch for the deck's infinite scroll. Same rules, same cursor. */
export async function loadMoreDiscover(
  cursor: string | null,
): Promise<ActionResult<DiscoveryPage>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const viewer = await loadViewer(userId);
  if (!viewer) return fail("NOT_FOUND");

  return ok(await discoverBatch(viewer, cursor));
}

const targetSchema = z.object({
  targetId: z.string().min(1).max(64),
  note: z.string().trim().max(140).optional(),
  idempotencyKey: z.string().min(8).max(128).optional(),
});

const REPORT_REASONS = [
  "fake_profile",
  "harassment",
  "nudity",
  "spam",
  "underage",
  "other",
] as const;

/** Ordered pair: userA is always the lexicographically smaller id. */
function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export type LikeResult = { matched: boolean; matchId: string | null };

/**
 * Insert like -> look for the reciprocal -> materialise the match, all in one
 * transaction. Idempotent by unique key and by client idempotency key, so a
 * double-tap on campus WiFi can never create two rows.
 */
export async function likeUser(input: {
  targetId: string;
  note?: string;
  idempotencyKey?: string;
}): Promise<ActionResult<LikeResult>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = targetSchema.safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  const { targetId } = parsed.data;
  if (targetId === userId) return fail("VALIDATION_FAILED");
  if (!(await checkLimit("like", userId))) return fail("RATE_LIMITED");

  const db = getDb();
  const hash = payloadHash({ targetId, note: parsed.data.note ?? null });

  try {
    const outcome = await db.transaction(async (tx) => {
      // Lock both people in a stable order so like/pass/block never interleave.
      const [a, b] = orderedPair(userId, targetId);
      await tx
        .select({ id: users.id })
        .from(users)
        .where(inArray(users.id, [a, b]))
        .orderBy(asc(users.id))
        .for("update");

      const [target] = await tx
        .select({
          id: users.id,
          deletedAt: users.deletedAt,
          accountStatus: users.accountStatus,
        })
        .from(users)
        .where(eq(users.id, targetId))
        .limit(1);
      if (!target || target.deletedAt || target.accountStatus !== "active") {
        return { kind: "not_found" as const };
      }

      const [blocked] = await tx
        .select({ blocker: blocks.blocker })
        .from(blocks)
        .where(
          or(
            and(eq(blocks.blocker, userId), eq(blocks.blocked, targetId)),
            and(eq(blocks.blocker, targetId), eq(blocks.blocked, userId)),
          ),
        )
        .limit(1);
      if (blocked) return { kind: "blocked" as const };

      const claim = await claimIdempotencyKey(tx, {
        userId,
        key: parsed.data.idempotencyKey,
        scope: "like",
        scopeId: targetId,
        hash,
      });
      if (claim.status === "duplicate") {
        return { kind: "ok" as const, value: claim.response as LikeResult };
      }
      if (claim.status === "conflict") return { kind: "conflict" as const };
      if (claim.status === "in_progress") return { kind: "in_progress" as const };

      await tx
        .insert(likes)
        .values({
          fromUser: userId,
          toUser: targetId,
          note: parsed.data.note?.length ? parsed.data.note : null,
        })
        .onConflictDoNothing();

      const [reciprocal] = await tx
        .select({ id: likes.id })
        .from(likes)
        .where(and(eq(likes.fromUser, targetId), eq(likes.toUser, userId)))
        .limit(1);

      let value: LikeResult = { matched: false, matchId: null };

      if (reciprocal) {
        const [created] = await tx
          .insert(matches)
          .values({ userA: a, userB: b })
          .onConflictDoNothing()
          .returning({ id: matches.id });

        if (created) {
          if (!meshAppRoutingEnabled()) {
            await ensureConversation(tx, { matchId: created.id, userA: a, userB: b });
          }
          value = { matched: true, matchId: created.id };
        } else {
          const [existing] = await tx
            .select({ id: matches.id })
            .from(matches)
            .where(and(eq(matches.userA, a), eq(matches.userB, b)))
            .limit(1);
          value = { matched: true, matchId: existing?.id ?? null };
        }
      }

      await completeIdempotencyKey(tx, {
        userId,
        key: parsed.data.idempotencyKey,
        response: value,
      });
      return { kind: "ok" as const, value };
    });

    if (outcome.kind === "not_found") return fail("NOT_FOUND");
    if (outcome.kind === "blocked") return fail("SAFETY_BLOCKED");
    if (outcome.kind === "conflict") {
      return fail("CONFLICT", "That like was retried with different details.");
    }
    if (outcome.kind === "in_progress") {
      return fail("CONFLICT", "That like is still being saved. Try again in a second.");
    }

    logger.info("like_created", {
      requestId,
      userId,
      targetId,
      matched: outcome.value.matched,
    });
    // Deliberately no revalidatePath("/discover"): the deck already advanced
    // optimistically. Only a new match touches the chat list.
    if (outcome.value.matched && outcome.value.matchId && meshAppRoutingEnabled()) {
      try {
        await provisionConversation(outcome.value.matchId);
      } catch (error) {
        logger.error("match_partition_provision_failed", {
          matchId: outcome.value.matchId,
          error: String(error),
        });
      }
    }
    if (outcome.value.matched) {
      revalidatePath("/chat");
    }
    return ok(outcome.value);
  } catch (error) {
    logger.error("like_failed", { requestId, userId, error: String(error) });
    return fail("INTERNAL");
  }
}

export async function passUser(input: {
  targetId: string;
  idempotencyKey?: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z
    .object({
      targetId: z.string().min(1).max(64),
      idempotencyKey: z.string().max(128).optional(),
    })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  if (parsed.data.targetId === userId) return fail("VALIDATION_FAILED");
  if (!(await checkLimit("pass", userId))) return fail("RATE_LIMITED");

  const db = getDb();
  const hash = payloadHash({ targetId: parsed.data.targetId });

  try {
    const outcome = await db.transaction(async (tx) => {
      const claim = await claimIdempotencyKey(tx, {
        userId,
        key: parsed.data.idempotencyKey,
        scope: "pass",
        scopeId: parsed.data.targetId,
        hash,
      });
      if (claim.status === "conflict") return "conflict" as const;
      if (claim.status === "in_progress") return "in_progress" as const;
      if (claim.status === "duplicate") return "ok" as const;

      await tx
        .insert(passes)
        .values({ fromUser: userId, toUser: parsed.data.targetId })
        .onConflictDoNothing();
      await completeIdempotencyKey(tx, {
        userId,
        key: parsed.data.idempotencyKey,
        response: null,
      });
      return "ok" as const;
    });
    if (outcome === "conflict") return fail("CONFLICT");
    if (outcome === "in_progress") return fail("CONFLICT");
    return ok(null);
  } catch (error) {
    await releaseIdempotencyKey(db, { userId, key: parsed.data.idempotencyKey }).catch(
      () => undefined,
    );
    logger.error("pass_failed", { userId, error: String(error) });
    return fail("INTERNAL");
  }
}

/** Block is one row, but it revokes every surface at once. */
export async function blockUser(input: {
  targetId: string;
  alsoUnmatch?: boolean;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z
    .object({ targetId: z.string().min(1).max(64), alsoUnmatch: z.boolean().optional() })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  const { targetId } = parsed.data;
  if (targetId === userId) return fail("VALIDATION_FAILED");

  const db = getDb();
  const [a, b] = orderedPair(userId, targetId);
  const mesh = meshAppRoutingEnabled();
  let meshMatchId: string | null = null;

  await db.transaction(async (tx) => {
    // Same lock order as like/pass: both people first, sorted by id.
    await tx
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.id, [a, b]))
      .orderBy(asc(users.id))
      .for("update");

    await tx
      .insert(blocks)
      .values({ blocker: userId, blocked: targetId })
      .onConflictDoNothing();
    await tx
      .delete(likes)
      .where(
        or(
          and(eq(likes.fromUser, userId), eq(likes.toUser, targetId)),
          and(eq(likes.fromUser, targetId), eq(likes.toUser, userId)),
        ),
      );

    const [existing] = await tx
      .select({ id: matches.id })
      .from(matches)
      .where(and(eq(matches.userA, a), eq(matches.userB, b)))
      .limit(1);
    if (existing) {
      await tx
        .select({ id: matches.id })
        .from(matches)
        .where(eq(matches.id, existing.id))
        .for("update");
      if (mesh) {
        meshMatchId = existing.id;
      } else {
        await enqueueMatchMediaDeletion(tx, {
          matchId: existing.id,
          actorId: userId,
          reason: "block",
        });
        await tx.delete(matches).where(eq(matches.id, existing.id));
      }
    }
  });

  if (mesh) {
    if (meshMatchId) {
      const matchId = meshMatchId;
      try {
        await withConversationAdminTransaction(matchId, async (tx) => {
          await tx
            .insert(blocks)
            .values({ blocker: userId, blocked: targetId })
            .onConflictDoNothing();
          await enqueueMatchMediaDeletion(tx, {
            matchId,
            actorId: userId,
            reason: "block",
          });
          await tx.delete(matches).where(eq(matches.id, matchId));
        });
      } catch (error) {
        logger.error("block_partition_delete_failed", {
          userId,
          matchId: meshMatchId,
          error: String(error),
        });
        // Durable retry: global block is already authoritative; propagate the
        // partition block and conversation cleanup when the node returns.
        await syncBlockPair(userId, targetId, true, [matchId]).catch(() => undefined);
      }
    } else {
      await syncBlockPair(userId, targetId, true).catch(() => undefined);
    }
  }

  logger.info("user_blocked", { userId, targetId });
  void processDeletionJobs(10).catch(() => undefined);
  revalidatePath("/discover");
  revalidatePath("/chat");
  revalidatePath("/settings");
  return ok(null);
}

export async function unblockUser(input: {
  targetId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ targetId: z.string().min(1).max(64) }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  await getDb()
    .delete(blocks)
    .where(and(eq(blocks.blocker, userId), eq(blocks.blocked, parsed.data.targetId)));
  if (meshAppRoutingEnabled()) {
    await syncBlockPair(userId, parsed.data.targetId, false).catch(() => undefined);
  }

  revalidatePath("/settings");
  return ok(null);
}

/** Report always stores a row; blocking is offered as a second, optional tap. */
export async function reportUser(input: {
  targetId: string;
  reason: (typeof REPORT_REASONS)[number];
  details?: string;
  alsoBlock?: boolean;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z
    .object({
      targetId: z.string().min(1).max(64),
      reason: z.enum(REPORT_REASONS),
      details: z.string().trim().max(500).optional(),
      alsoBlock: z.boolean().optional(),
    })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  if (parsed.data.targetId === userId) return fail("VALIDATION_FAILED");
  if (!(await checkLimit("report", userId))) return fail("RATE_LIMITED");

  await getDb()
    .insert(reports)
    .values({
      reporter: userId,
      subject: parsed.data.targetId,
      reason: parsed.data.reason,
      details: parsed.data.details?.length ? parsed.data.details : null,
    });

  if (parsed.data.alsoBlock) {
    await blockUser({ targetId: parsed.data.targetId });
  }

  logger.info("report_created", { userId, reason: parsed.data.reason });
  revalidatePath("/discover");
  return ok(null);
}
