"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult, type ErrorCode } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import {
  meshAppRoutingEnabled,
  withConversationAdminTransaction,
  withConversationRead,
} from "@/lib/chatmesh/dbmesh/app-router";
import { matches, mutes } from "@/lib/db/schema";
import { enqueueMatchMediaDeletion, lockedMatchForUser } from "@/lib/chatmesh/core/chat";
import {
  deleteChatMessage,
  editChatMessage,
  hideChatMessage,
  sendChatMessage,
  updateChatReceipt,
} from "@/lib/chatmesh/core/service";
import { processDeletionJobs } from "@/lib/media/cleanup";
import { logger, newRequestId } from "@/lib/observability/logger";

/** Maps ChatMesh service codes onto the existing warm ActionResult contract. */
function mapFailure(code: string, message?: string): ActionResult<never> {
  const map: Record<string, ErrorCode> = {
    AUTH_REQUIRED: "AUTH_UNAUTHENTICATED",
    AUTH_REVOKED: "AUTH_REVOKED",
    NOT_FOUND: "NOT_FOUND",
    VALIDATION_ERROR: "VALIDATION_FAILED",
    CONFLICT: "CONFLICT",
    SAFETY_BLOCKED: "SAFETY_BLOCKED",
    RATE_LIMITED: "RATE_LIMITED",
    RESET_REQUIRED: "RESET_REQUIRED",
    QUOTA_GUARD: "QUOTA_GUARD",
    RETRY_AFTER: "RETRY_AFTER",
    UNAVAILABLE: "UNAVAILABLE",
    PENDING: "PENDING",
    INTERNAL: "INTERNAL",
  };
  return fail(map[code] ?? "INTERNAL", message);
}

export type SentMessage = {
  id: string;
  body: string;
  sender: string;
  createdAt: string;
  kind: string;
  mediaKey: string | null;
  mediaMime: string | null;
  durationMs: number | null;
  clientId: string;
  sequence: number;
  revision: number;
  durability: "local_commit";
};

async function matchForUser(matchId: string, userId: string) {
  const match = await withConversationRead(matchId, async (db) => {
    const [row] = await db
      .select({ id: matches.id, userA: matches.userA, userB: matches.userB })
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1);
    return row ?? null;
  }).catch(() => null);
  if (!match) return null;
  if (match.userA !== userId && match.userB !== userId) return null;
  return { ...match, otherId: match.userA === userId ? match.userB : match.userA };
}

/**
 * Durable send. The old version claimed an idempotency key in its own
 * transaction, inserted in another, and on a duplicate returned whatever the
 * newest message in the chat was (or invented a "duplicate-<uuid>" success).
 * Now the message row, ordered event, inbox projection, outbox row and client
 * id uniqueness commit in ONE transaction; a retry returns that exact row.
 */
export async function sendMessage(input: {
  matchId: string;
  body?: string;
  kind?: "text" | "image" | "audio";
  mediaKey?: string;
  mediaMime?: string;
  durationMs?: number;
  /** Stable client id; old callers send it as idempotencyKey. */
  clientId?: string;
  idempotencyKey?: string;
}): Promise<ActionResult<SentMessage>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const result = await sendChatMessage(userId, input);
  if (!result.ok) return mapFailure(result.code, result.message);

  if (!result.data.duplicate) {
    revalidatePath("/chat");
    revalidatePath(`/chat/${input.matchId}`);
  }

  return ok(result.data.message as SentMessage);
}

/** Rewrites one of my own text messages with an optimistic revision check. */
export async function editMessage(input: {
  messageId: string;
  body: string;
  expectedRevision?: number;
}): Promise<ActionResult<{ editedAt: string; revision: number }>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const result = await editChatMessage(userId, input);
  if (!result.ok) return mapFailure(result.code, result.message);
  return ok({ editedAt: result.data.editedAt, revision: result.data.message.revision });
}

/** Delete for everyone: tombstone + durable object deletion job. */
export async function deleteMessage(input: {
  messageId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const result = await deleteChatMessage(userId, input);
  if (!result.ok) return mapFailure(result.code, result.message);
  return ok(null);
}

/** "Delete for me": hides the bubble on my side only. */
export async function deleteMessageForMe(input: {
  messageId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const result = await hideChatMessage(userId, input);
  if (!result.ok) return mapFailure(result.code, result.message);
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

  if (meshAppRoutingEnabled()) {
    await withConversationAdminTransaction(match.id, async (tx) => {
      if (parsed.data.muted) {
        await tx
          .insert(mutes)
          .values({ matchId: match.id, userId })
          .onConflictDoNothing();
      } else {
        await tx
          .delete(mutes)
          .where(and(eq(mutes.matchId, match.id), eq(mutes.userId, userId)));
      }
    });
  } else {
    const db = getDb();
    if (parsed.data.muted) {
      await db.insert(mutes).values({ matchId: match.id, userId }).onConflictDoNothing();
    } else {
      await db
        .delete(mutes)
        .where(and(eq(mutes.matchId, match.id), eq(mutes.userId, userId)));
    }
  }

  return ok({ muted: parsed.data.muted });
}

/**
 * Seen watermark. `sequence` is the highest contiguous message the client has
 * actually displayed in a focused thread. Without it (old client), the server
 * uses the latest committed sequence. Monotonic: an older value is ignored.
 */
export async function markConversationRead(input: {
  matchId: string;
  sequence?: number;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const result = await updateChatReceipt(userId, {
    matchId: input.matchId,
    kind: "read",
    sequence: input.sequence,
  });
  if (!result.ok) return mapFailure(result.code, result.message);
  // Deliberately no revalidatePath: a read receipt must not re-render the page.
  return ok(null);
}

/** Delivered watermark: the recipient device applied events up to `sequence`. */
export async function markConversationDelivered(input: {
  matchId: string;
  sequence: number;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const result = await updateChatReceipt(userId, {
    matchId: input.matchId,
    kind: "delivered",
    sequence: input.sequence,
  });
  if (!result.ok) return mapFailure(result.code, result.message);
  return ok(null);
}

/**
 * Unmatch removes the match and every message row (FK cascade). Attachment
 * keys are enumerated first and queued as durable deletion jobs in the same
 * transaction, so a failed R2 delete can never be forgotten.
 */
export async function unmatch(input: { matchId: string }): Promise<ActionResult<null>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ matchId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  let removed: string | null = null;
  if (meshAppRoutingEnabled()) {
    removed = await withConversationAdminTransaction(parsed.data.matchId, async (tx) => {
      const match = await lockedMatchForUser(tx, parsed.data.matchId, userId);
      if (!match) return null;
      await enqueueMatchMediaDeletion(tx, {
        matchId: match.id,
        actorId: userId,
        reason: "unmatch",
      });
      await tx.delete(matches).where(eq(matches.id, match.id));
      return match.id;
    }).catch(() => null);
    if (removed) {
      // Control DB is authoritative for the global match registry.
      await getDb().delete(matches).where(eq(matches.id, removed));
    }
  } else {
    const db = getDb();
    removed = await db.transaction(async (tx) => {
      const match = await lockedMatchForUser(tx, parsed.data.matchId, userId);
      if (!match) return null;

      await enqueueMatchMediaDeletion(tx, {
        matchId: match.id,
        actorId: userId,
        reason: "unmatch",
      });
      await tx.delete(matches).where(eq(matches.id, match.id));
      return match.id;
    });
  }

  if (!removed) return fail("NOT_FOUND");

  logger.info("unmatched", { requestId, userId, matchId: removed });
  void processDeletionJobs(10).catch(() => undefined);
  revalidatePath("/chat");
  return ok(null);
}
