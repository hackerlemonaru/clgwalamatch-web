"use server";

import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { blocks, matches, messages } from "@/lib/db/schema";
import { claimIdempotencyKey } from "@/lib/idempotency";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";

const sendSchema = z.object({
  matchId: z.string().uuid(),
  body: z.string().trim().min(1).max(2000),
  idempotencyKey: z.string().min(8).max(128).optional(),
});

export type SentMessage = {
  id: string;
  body: string;
  sender: string;
  createdAt: string;
};

async function matchForUser(matchId: string, userId: string) {
  const [match] = await getDb()
    .select({ id: matches.id, userA: matches.userA, userB: matches.userB })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);
  if (!match) return null;
  if (match.userA !== userId && match.userB !== userId) return null;
  return { ...match, otherId: match.userA === userId ? match.userB : match.userA };
}

export async function sendMessage(input: {
  matchId: string;
  body: string;
  idempotencyKey?: string;
}): Promise<ActionResult<SentMessage>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = sendSchema.safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  if (!checkLimit("message", userId)) return fail("RATE_LIMITED");

  const match = await matchForUser(parsed.data.matchId, userId);
  if (!match) return fail("NOT_FOUND");

  const db = getDb();
  const [blocked] = await db
    .select({ blocker: blocks.blocker })
    .from(blocks)
    .where(
      or(
        and(eq(blocks.blocker, userId), eq(blocks.blocked, match.otherId)),
        and(eq(blocks.blocker, match.otherId), eq(blocks.blocked, userId)),
      ),
    )
    .limit(1);
  if (blocked) return fail("SAFETY_BLOCKED");

  const claimed = await claimIdempotencyKey(db, {
    userId,
    key: parsed.data.idempotencyKey,
    scope: "message",
  });
  if (!claimed) {
    const [existing] = await db
      .select({
        id: messages.id,
        body: messages.body,
        sender: messages.sender,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(eq(messages.matchId, match.id))
      .orderBy(sql`${messages.createdAt} desc`)
      .limit(1);

    if (existing) {
      return ok({ ...existing, createdAt: existing.createdAt.toISOString() });
    }
    return ok({
      id: "duplicate",
      body: parsed.data.body,
      sender: userId,
      createdAt: new Date().toISOString(),
    });
  }

  const [created] = await db
    .insert(messages)
    .values({ matchId: match.id, sender: userId, body: parsed.data.body })
    .returning({
      id: messages.id,
      body: messages.body,
      sender: messages.sender,
      createdAt: messages.createdAt,
    });

  if (!created) return fail("INTERNAL");

  logger.info("message_sent", { requestId, userId, matchId: match.id });
  revalidatePath("/chat");
  revalidatePath(`/chat/${match.id}`);

  return ok({ ...created, createdAt: created.createdAt.toISOString() });
}

/** Marks the other person's messages as read. Called by the open thread. */
export async function markConversationRead(input: {
  matchId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ matchId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const match = await matchForUser(parsed.data.matchId, userId);
  if (!match) return fail("NOT_FOUND");

  await getDb()
    .update(messages)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(messages.matchId, match.id),
        ne(messages.sender, userId),
        isNull(messages.readAt),
      ),
    );

  revalidatePath("/chat");
  return ok(null);
}

/** Unmatch is a hard delete of the pair; messages cascade away with it. */
export async function unmatch(input: { matchId: string }): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ matchId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const match = await matchForUser(parsed.data.matchId, userId);
  if (!match) return fail("NOT_FOUND");

  await getDb().delete(matches).where(eq(matches.id, match.id));

  logger.info("unmatched", { userId, matchId: match.id });
  revalidatePath("/matches");
  revalidatePath("/chat");
  return ok(null);
}
