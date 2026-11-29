"use server";

import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { blocks, matches, messageHides, messages, mutes } from "@/lib/db/schema";
import { claimIdempotencyKey } from "@/lib/idempotency";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { deleteObject } from "@/lib/storage/r2";

const sendSchema = z
  .object({
    matchId: z.string().uuid(),
    body: z.string().trim().max(2000).default(""),
    kind: z.enum(["text", "image", "audio"]).default("text"),
    /** Server-minted key returned by /api/chat/upload. Never a URL. */
    mediaKey: z
      .string()
      .regex(
        /^chat\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+\.(jpg|jpeg|png|webp|avif|webm|ogg|mp4|m4a)$/,
      )
      .optional(),
    mediaMime: z.string().max(80).optional(),
    durationMs: z.number().int().min(0).max(600_000).optional(),
    idempotencyKey: z.string().min(8).max(128).optional(),
  })
  .refine((value) => value.kind === "text" || Boolean(value.mediaKey), {
    message: "Media messages need an uploaded file.",
    path: ["mediaKey"],
  })
  .refine((value) => value.kind !== "text" || value.body.length > 0, {
    message: "Type something first.",
    path: ["body"],
  });

export type SentMessage = {
  id: string;
  body: string;
  sender: string;
  createdAt: string;
  kind: string;
  mediaKey: string | null;
  mediaMime: string | null;
  durationMs: number | null;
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
  body?: string;
  kind?: "text" | "image" | "audio";
  mediaKey?: string;
  mediaMime?: string;
  durationMs?: number;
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

  /**
   * A media key is a capability. Shape alone was not enough: a key learned from
   * anywhere (a shared URL, a shared device) could be attached into any
   * conversation. The middle segment is the uploader's id, so prove it is ours
   * — the same check event posters already had.
   */
  if (parsed.data.mediaKey && !parsed.data.mediaKey.startsWith(`chat/${userId}/`)) {
    return fail("VALIDATION_FAILED", "That attachment isn't yours. Upload it again.");
  }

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
        kind: messages.kind,
        mediaKey: messages.mediaKey,
        mediaMime: messages.mediaMime,
        durationMs: messages.durationMs,
      })
      .from(messages)
      .where(eq(messages.matchId, match.id))
      .orderBy(sql`${messages.createdAt} desc`)
      .limit(1);

    if (existing) {
      return ok({ ...existing, createdAt: existing.createdAt.toISOString() });
    }
    return ok({
      id: `duplicate-${crypto.randomUUID()}`,
      body: parsed.data.body,
      sender: userId,
      createdAt: new Date().toISOString(),
      kind: parsed.data.kind,
      mediaKey: parsed.data.mediaKey ?? null,
      mediaMime: parsed.data.mediaMime ?? null,
      durationMs: parsed.data.durationMs ?? null,
    });
  }

  const [created] = await db
    .insert(messages)
    .values({
      matchId: match.id,
      sender: userId,
      body: parsed.data.body,
      kind: parsed.data.kind,
      mediaKey: parsed.data.mediaKey ?? null,
      mediaMime: parsed.data.mediaMime ?? null,
      durationMs: parsed.data.durationMs ?? null,
    })
    .returning({
      id: messages.id,
      body: messages.body,
      sender: messages.sender,
      createdAt: messages.createdAt,
      kind: messages.kind,
      mediaKey: messages.mediaKey,
      mediaMime: messages.mediaMime,
      durationMs: messages.durationMs,
    });

  if (!created) return fail("INTERNAL");

  logger.info("message_sent", { requestId, userId, matchId: match.id });
  revalidatePath("/chat");
  revalidatePath(`/chat/${match.id}`);

  return ok({ ...created, createdAt: created.createdAt.toISOString() });
}

/** Rewrites one of my own text messages. Media captions are editable too. */
export async function editMessage(input: {
  messageId: string;
  body: string;
}): Promise<ActionResult<{ editedAt: string }>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z
    .object({ messageId: z.string().uuid(), body: z.string().trim().min(1).max(2000) })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const db = getDb();
  const [row] = await db
    .select({ id: messages.id, sender: messages.sender, deletedAt: messages.deletedAt })
    .from(messages)
    .where(eq(messages.id, parsed.data.messageId))
    .limit(1);

  if (!row || row.deletedAt) return fail("NOT_FOUND");
  if (row.sender !== userId) return fail("NOT_FOUND");

  const editedAt = new Date();
  await db
    .update(messages)
    .set({ body: parsed.data.body, editedAt })
    .where(and(eq(messages.id, row.id), eq(messages.sender, userId)));

  return ok({ editedAt: editedAt.toISOString() });
}

/** Soft delete: the bubble stays as "This message was deleted". */
export async function deleteMessage(input: {
  messageId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ messageId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const db = getDb();
  const [row] = await db
    .select({ id: messages.id, sender: messages.sender, mediaKey: messages.mediaKey })
    .from(messages)
    .where(eq(messages.id, parsed.data.messageId))
    .limit(1);

  if (!row) return fail("NOT_FOUND");
  if (row.sender !== userId) return fail("NOT_FOUND");

  await db
    .update(messages)
    .set({ deletedAt: new Date(), body: "", mediaKey: null })
    .where(and(eq(messages.id, row.id), eq(messages.sender, userId)));

  // Nulling the column used to leave the object in the bucket forever.
  if (row.mediaKey) await deleteObject(row.mediaKey).catch(() => undefined);

  return ok(null);
}

/**
 * "Delete for me": hides the bubble on my side only. Works on the other
 * person's messages too, which is the whole point — deleting for everyone
 * stays restricted to what I sent.
 */
export async function deleteMessageForMe(input: {
  messageId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ messageId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const db = getDb();
  const [row] = await db
    .select({ matchId: messages.matchId })
    .from(messages)
    .where(eq(messages.id, parsed.data.messageId))
    .limit(1);
  if (!row) return fail("NOT_FOUND");

  // Membership check: I can only hide messages in my own conversation.
  const match = await matchForUser(row.matchId, userId);
  if (!match) return fail("NOT_FOUND");

  await db
    .insert(messageHides)
    .values({ messageId: parsed.data.messageId, userId })
    .onConflictDoNothing();

  return ok(null);
}

/** Mute is per person per conversation; the other side is unaffected. */
export async function setConversationMuted(input: {
  matchId: string;
  muted: boolean;
}): Promise<ActionResult<{ muted: boolean }>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z
    .object({ matchId: z.string().uuid(), muted: z.boolean() })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const match = await matchForUser(parsed.data.matchId, userId);
  if (!match) return fail("NOT_FOUND");

  const db = getDb();
  if (parsed.data.muted) {
    await db.insert(mutes).values({ matchId: match.id, userId }).onConflictDoNothing();
  } else {
    await db
      .delete(mutes)
      .where(and(eq(mutes.matchId, match.id), eq(mutes.userId, userId)));
  }

  return ok({ muted: parsed.data.muted });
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
  revalidatePath("/chat");
  return ok(null);
}
