"use server";

import { and, asc, eq, ne, or, sql } from "drizzle-orm";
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
 *  - only age-verified accounts can queue,
 *  - a student is paired with someone they have not matched with and have not
 *    chatted with anonymously in the last six hours,
 *  - one active pairing per person, enforced by partial unique indexes,
 *  - queue entry / cancellation / pairing all happen inside ONE transaction
 *    under one advisory lock (the old code inserted the queue row after the
 *    pairing transaction, leaving stale rows and double pairings),
 *  - either side can end the thread for both, in one tap,
 *  - the other person's real id never leaves the server.
 */

const PAIR_WINDOW = sql`now() - interval '6 hours'`;

type PairResult =
  | { status: "matched"; threadId: string }
  | { status: "waiting"; topic: string }
  | { status: "already"; threadId: string };

function isUniqueViolation(error: unknown): boolean {
  const code =
    (error as { code?: string; cause?: { code?: string } })?.code ??
    (error as { cause?: { code?: string } })?.cause?.code;
  return code === "23505";
}

export async function startAnonymousChat(input: {
  topic?: string;
}): Promise<ActionResult<PairResult>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!(await checkLimit("anon", userId))) return fail("RATE_LIMITED");

  const parsed = z
    .object({ topic: z.enum(ANON_TOPIC_VALUES).default("anything") })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  const topic = parsed.data.topic;

  const db = getDb();

  try {
    const outcome = await db.transaction(async (tx) => {
      // One pairing decision at a time across the queue.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('anon-pair'))`);

      const [active] = await tx
        .select({ id: anonThreads.id })
        .from(anonThreads)
        .where(
          and(
            or(eq(anonThreads.userA, userId), eq(anonThreads.userB, userId)),
            eq(anonThreads.status, "active"),
            sql`${anonThreads.createdAt} > now() - interval '12 hours'`,
          ),
        )
        .limit(1);
      if (active) {
        await tx.delete(anonQueue).where(eq(anonQueue.userId, userId));
        return { status: "already" as const, threadId: active.id };
      }

      // An abandoned tab must not hold a desk in the queue forever.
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
              select 1 from matches m
              where (m.user_a = ${userId} and m.user_b = ${anonQueue.userId})
                 or (m.user_b = ${userId} and m.user_a = ${anonQueue.userId})
            )`,
            sql`not exists (
              select 1 from anon_threads t
              where t.created_at > ${PAIR_WINDOW}
                and ((t.user_a = ${userId} and t.user_b = ${anonQueue.userId})
                  or (t.user_b = ${userId} and t.user_a = ${anonQueue.userId}))
            )`,
            sql`not exists (
              select 1 from blocks b
              where (b.blocker = ${userId} and b.blocked = ${anonQueue.userId})
                 or (b.blocker = ${anonQueue.userId} and b.blocked = ${userId})
            )`,
            sql`not exists (
              select 1 from users u
              where u.id = ${anonQueue.userId}
                and (u.deleted_at is not null or u.account_status <> 'active')
            )`,
          ),
        )
        .orderBy(asc(anonQueue.joinedAt))
        .limit(1);

      if (!candidate) {
        // Insert my own queue row inside the SAME transaction as the check.
        await tx
          .insert(anonQueue)
          .values({ userId, topic })
          .onConflictDoUpdate({
            target: anonQueue.userId,
            set: { topic, joinedAt: new Date() },
          });
        return { status: "waiting" as const, topic };
      }

      const [first, second] =
        userId < candidate.userId
          ? [userId, candidate.userId]
          : [candidate.userId, userId];

      const [thread] = await tx
        .insert(anonThreads)
        .values({ userA: first, userB: second, topic: candidate.topic })
        .returning({ id: anonThreads.id });

      await tx
        .delete(anonQueue)
        .where(or(eq(anonQueue.userId, userId), eq(anonQueue.userId, candidate.userId)));

      if (!thread) throw new Error("anon_thread_insert_failed");
      return { status: "matched" as const, threadId: thread.id };
    });

    if (outcome.status === "matched") {
      logger.info("anon_paired", { requestId, userId, threadId: outcome.threadId });
      revalidatePath("/chat");
      return ok({ status: "matched", threadId: outcome.threadId });
    }
    if (outcome.status === "already") {
      return ok({ status: "already", threadId: outcome.threadId });
    }
    return ok({ status: "waiting", topic: outcome.topic });
  } catch (error) {
    if (isUniqueViolation(error)) {
      // Another concurrent request won the active-pairing race.
      const existing = await getActiveAnonThread(userId);
      if (existing) return ok({ status: "already", threadId: existing.id });
    }
    logger.error("anon_pair_failed", { requestId, userId, error: String(error) });
    return fail("INTERNAL");
  }
}

/**
 * Read-only status check for the open lobby. The old version deleted a stale
 * queue row from this read; expiry is now decided by the caller without a
 * write, and cleanup happens on start/cancel and in the maintenance job.
 */
export async function pollAnonymousStatus(): Promise<
  ActionResult<{ status: "idle" | "waiting" | "matched"; threadId: string | null }>
> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const thread = await getActiveAnonThread(userId);
  if (thread) return ok({ status: "matched", threadId: thread.id });

  const queued = await getQueueEntry(userId);
  if (!queued) return ok({ status: "idle", threadId: null });

  const ageMs = Date.now() - queued.joinedAt.getTime();
  if (ageMs > 10 * 60 * 1000) return ok({ status: "idle", threadId: null });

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
  if (!(await checkLimit("message", userId))) return fail("RATE_LIMITED");

  const parsed = z
    .object({ threadId: z.string().uuid(), body: z.string().trim().min(1).max(1000) })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  try {
    const outcome = await getDb().transaction(async (tx) => {
      const [row] = await tx
        .select({
          id: anonThreads.id,
          status: anonThreads.status,
          userA: anonThreads.userA,
          userB: anonThreads.userB,
        })
        .from(anonThreads)
        .where(eq(anonThreads.id, parsed.data.threadId))
        .for("update")
        .limit(1);
      if (!row) return { kind: "not_found" as const };
      if (row.userA !== userId && row.userB !== userId)
        return { kind: "not_found" as const };
      if (row.status !== "active") return { kind: "ended" as const };

      const otherId = row.userA === userId ? row.userB : row.userA;
      const [blocked] = await tx
        .select({ blocker: blocks.blocker })
        .from(blocks)
        .where(
          or(
            and(eq(blocks.blocker, userId), eq(blocks.blocked, otherId)),
            and(eq(blocks.blocker, otherId), eq(blocks.blocked, userId)),
          ),
        )
        .limit(1);
      if (blocked) return { kind: "blocked" as const };

      const [created] = await tx
        .insert(anonMessages)
        .values({ threadId: row.id, sender: userId, body: parsed.data.body })
        .returning({
          id: anonMessages.id,
          body: anonMessages.body,
          createdAt: anonMessages.createdAt,
        });
      if (!created) throw new Error("anon_message_insert_failed");
      return { kind: "ok" as const, created };
    });

    if (outcome.kind === "not_found") return fail("NOT_FOUND");
    if (outcome.kind === "ended") return fail("CONFLICT", "This chat has ended.");
    if (outcome.kind === "blocked") return fail("SAFETY_BLOCKED");

    return ok({
      id: outcome.created.id,
      body: outcome.created.body,
      sender: "me" as const,
      createdAt: outcome.created.createdAt.toISOString(),
    });
  } catch (error) {
    logger.error("anon_send_failed", { userId, error: String(error) });
    return fail("INTERNAL");
  }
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
  if (!(await checkLimit("report", userId))) return fail("RATE_LIMITED");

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
