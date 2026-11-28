"use server";

import { and, eq, or } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { blocks, likes, matches, passes, reports, users } from "@/lib/db/schema";
import { claimIdempotencyKey, releaseIdempotencyKey } from "@/lib/idempotency";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";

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
  if (!checkLimit("like", userId)) return fail("RATE_LIMITED");

  const db = getDb();

  const [target] = await db
    .select({ id: users.id, deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, targetId))
    .limit(1);
  if (!target || target.deletedAt) return fail("NOT_FOUND");

  const [blocked] = await db
    .select({ blocker: blocks.blocker })
    .from(blocks)
    .where(
      or(
        and(eq(blocks.blocker, userId), eq(blocks.blocked, targetId)),
        and(eq(blocks.blocker, targetId), eq(blocks.blocked, userId)),
      ),
    )
    .limit(1);
  if (blocked) return fail("SAFETY_BLOCKED");

  const claimed = await claimIdempotencyKey(db, {
    userId,
    key: parsed.data.idempotencyKey,
    scope: "like",
  });
  if (!claimed) {
    const [existing] = await db
      .select({ id: matches.id })
      .from(matches)
      .where(
        or(
          and(eq(matches.userA, userId), eq(matches.userB, targetId)),
          and(eq(matches.userA, targetId), eq(matches.userB, userId)),
        ),
      )
      .limit(1);
    return ok({ matched: Boolean(existing), matchId: existing?.id ?? null });
  }

  try {
    const result = await db.transaction(async (tx) => {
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

      if (!reciprocal) return { matched: false, matchId: null };

      const [a, b] = orderedPair(userId, targetId);
      const [created] = await tx
        .insert(matches)
        .values({ userA: a, userB: b })
        .onConflictDoNothing()
        .returning({ id: matches.id });

      if (created) return { matched: true, matchId: created.id };

      const [existing] = await tx
        .select({ id: matches.id })
        .from(matches)
        .where(and(eq(matches.userA, a), eq(matches.userB, b)))
        .limit(1);

      return { matched: true, matchId: existing?.id ?? null };
    });

    logger.info("like_created", { requestId, userId, targetId, matched: result.matched });
    // Deliberately no revalidatePath("/discover"): the deck already advanced
    // optimistically, and re-rendering the whole page on every like is a
    // round trip the phone should not pay for (or fail on).
    if (result.matched) {
      revalidatePath("/matches");
      revalidatePath("/chat");
    }
    return ok(result);
  } catch (error) {
    await releaseIdempotencyKey(db, { userId, key: parsed.data.idempotencyKey });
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
  if (!checkLimit("pass", userId)) return fail("RATE_LIMITED");

  const db = getDb();
  const claimed = await claimIdempotencyKey(db, {
    userId,
    key: parsed.data.idempotencyKey,
    scope: "pass",
  });
  if (!claimed) return ok(null);

  await db
    .insert(passes)
    .values({ fromUser: userId, toUser: parsed.data.targetId })
    .onConflictDoNothing();

  return ok(null);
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

  await db.transaction(async (tx) => {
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
    await tx.delete(matches).where(and(eq(matches.userA, a), eq(matches.userB, b)));
  });

  logger.info("user_blocked", { userId, targetId });
  revalidatePath("/discover");
  revalidatePath("/matches");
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
  if (!checkLimit("report", userId)) return fail("RATE_LIMITED");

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
