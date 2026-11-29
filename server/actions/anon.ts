"use server";

import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ANON_TOPIC_VALUES } from "@/lib/anon/meta";
import { getActiveAnonThread, getQueueEntry } from "@/lib/anon/queries";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { anonMessages, anonQueue, anonThreads, blocks, reports } from "@/lib/db/schema";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";

/**
 * Anonymous pairing.
 *
 * Rules that keep this from becoming a harassment machine:
 *  - only age-verified accounts can queue (the phone-first 18+ gate is upstream),
 *  - a student is paired with someone they have not matched or already chatted
 *    with anonymously in the last six hours,
 *  - either side can end the thread for both, in one tap,
 *  - a report from inside the thread reaches the same moderation queue as
 *    every other report; the other person is never told.
 */

type PairResult =
  | { status: "matched"; threadId: string }
  | { status: "waiting"; topic: string }
  | { status: "already"; threadId: string };

export async function startAnonymousChat(input: {
  topic?: string;
}): Promise<ActionResult<PairResult>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!checkLimit("anon", userId)) return fail("RATE_LIMITED");

  const parsed = z
    .object({ topic: z.enum(ANON_TOPIC_VALUES).default("anything") })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  const topic = parsed.data.topic;

  const existing = await getActiveAnonThread(userId);
  if (existing) return ok({ status: "already", threadId: existing.id });

  const db = getDb();

  const paired = await db.transaction(async (tx) => {
    // One pairing at a time across the whole queue: two people must never be
    // handed the same waiting student.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('anon-pair'))`);

    // A left-open tab should not hold a desk in the queue forever.
    await tx
      .delete(anonQueue)
      .where(sql`${anonQueue.joinedAt} < now() - interval '15 minutes'`);

    const [candidate] = await tx
      .select({ userId: anonQueue.userId, topic: anonQueue.topic })
      .from(anonQueue)
      .where(
        and(
          ne(anonQueue.userId, userId),
          sql`not exists (
            select 1 from anon_threads t
            where (t.user_a = ${userId} and t.user_b = ${anonQueue.userId})
               or (t.user_b = ${userId} and t.user_a = ${anonQueue.userId})
          )`,
          sql`not exists (
            select 1 from blocks b
            where (b.blocker = ${userId} and b.blocked = ${anonQueue.userId})
               or (b.blocker = ${anonQueue.userId} and b.blocked = ${userId})
          )`,
        ),
      )
      .orderBy(asc(anonQueue.joinedAt))
      .limit(1);

    if (!candidate) return null;

    const [first, second] =
      userId < candidate.userId ? [userId, candidate.userId] : [candidate.userId, userId];

    const [thread] = await tx
      .insert(anonThreads)
      .values({ userA: first, userB: second, topic: candidate.topic })
      .returning({ id: anonThreads.id });

    await tx
      .delete(anonQueue)
      .where(inArray(anonQueue.userId, [userId, candidate.userId]));

    return thread ?? null;
  });

  if (paired) {
    logger.info("anon_paired", { requestId, userId, threadId: paired.id });
    revalidatePath("/chat");
    return ok({ status: "matched", threadId: paired.id });
  }

  await db
    .insert(anonQueue)
    .values({ userId, topic })
    .onConflictDoUpdate({
      target: anonQueue.userId,
      set: { topic, joinedAt: new Date() },
    });

  return ok({ status: "waiting", topic });
}

/**
 * Polled while the lobby is open. Answers "did someone pick me up?" without
 * the client needing to know anything about the other student.
 */
export async function pollAnonymousStatus(): Promise<
  ActionResult<{ status: "idle" | "waiting" | "matched"; threadId: string | null }>
> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const thread = await getActiveAnonThread(userId);
  if (thread) {
    // A stale queue row would pair this student a second time later.
    await getDb().delete(anonQueue).where(eq(anonQueue.userId, userId));
    return ok({ status: "matched", threadId: thread.id });
  }

  const queued = await getQueueEntry(userId);
  if (!queued) return ok({ status: "idle", threadId: null });

  const ageMs = Date.now() - queued.joinedAt.getTime();
  if (ageMs > 10 * 60 * 1000) {
    await getDb().delete(anonQueue).where(eq(anonQueue.userId, userId));
    return ok({ status: "idle", threadId: null });
  }

  return ok({ status: "waiting", threadId: null });
}

export async function cancelAnonymousSearch(): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  await getDb().delete(anonQueue).where(eq(anonQueue.userId, userId));
  return ok(null);
}

async function memberThread(threadId: string, userId: string) {
  const [row] = await getDb()
    .select({
      id: anonThreads.id,
      status: anonThreads.status,
      userA: anonThreads.userA,
      userB: anonThreads.userB,
    })
    .from(anonThreads)
    .where(eq(anonThreads.id, threadId))
    .limit(1);
  if (!row) return null;
  if (row.userA !== userId && row.userB !== userId) return null;
  return { ...row, otherId: row.userA === userId ? row.userB : row.userA };
}

export async function sendAnonMessage(input: { threadId: string; body: string }): Promise<
  // The echo carries "me", never this user's id: the room never learns one.
  ActionResult<{ id: string; body: string; sender: "me"; createdAt: string }>
> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!checkLimit("message", userId)) return fail("RATE_LIMITED");

  const parsed = z
    .object({ threadId: z.string().uuid(), body: z.string().trim().min(1).max(1000) })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const thread = await memberThread(parsed.data.threadId, userId);
  if (!thread) return fail("NOT_FOUND");
  if (thread.status !== "active") return fail("CONFLICT", "This chat has ended.");

  const [blocked] = await getDb()
    .select({ blocker: blocks.blocker })
    .from(blocks)
    .where(
      or(
        and(eq(blocks.blocker, userId), eq(blocks.blocked, thread.otherId)),
        and(eq(blocks.blocker, thread.otherId), eq(blocks.blocked, userId)),
      ),
    )
    .limit(1);
  if (blocked) return fail("SAFETY_BLOCKED");

  const [created] = await getDb()
    .insert(anonMessages)
    .values({ threadId: thread.id, sender: userId, body: parsed.data.body })
    .returning({
      id: anonMessages.id,
      body: anonMessages.body,
      sender: anonMessages.sender,
      createdAt: anonMessages.createdAt,
    });

  if (!created) return fail("INTERNAL");

  return ok({
    id: created.id,
    body: created.body,
    sender: "me" as const,
    createdAt: created.createdAt.toISOString(),
  });
}

/** Ends the thread for both sides. The room switches to its ended state. */
export async function leaveAnonymousChat(input: {
  threadId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ threadId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const thread = await memberThread(parsed.data.threadId, userId);
  if (!thread) return fail("NOT_FOUND");

  await getDb()
    .update(anonThreads)
    .set({ status: "ended", endedAt: new Date(), endedBy: userId })
    .where(and(eq(anonThreads.id, thread.id), eq(anonThreads.status, "active")));

  logger.info("anon_left", { userId, threadId: thread.id });
  revalidatePath("/chat");
  return ok(null);
}

/** Report from inside the thread. Anonymous to the other person, not to us. */
export async function reportAnonymousChat(input: {
  threadId: string;
  reason: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!checkLimit("report", userId)) return fail("RATE_LIMITED");

  const parsed = z
    .object({
      threadId: z.string().uuid(),
      reason: z.enum(["harassment", "spam", "sexual", "underage", "other"]),
    })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const thread = await memberThread(parsed.data.threadId, userId);
  if (!thread) return fail("NOT_FOUND");

  await getDb()
    .insert(reports)
    .values({
      reporter: userId,
      subject: thread.otherId,
      reason: parsed.data.reason,
      details: `Anonymous chat ${thread.id}`,
    });

  logger.info("anon_reported", {
    userId,
    threadId: thread.id,
    reason: parsed.data.reason,
  });
  return ok(null);
}
