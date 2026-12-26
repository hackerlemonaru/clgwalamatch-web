import { z } from "zod";
import { getDb } from "@/lib/db";
import { checkLimit } from "@/lib/ratelimit";
import { logger, newRequestId } from "@/lib/observability/logger";
import { classifySqlError } from "@/lib/chatmesh/observability/request-trace";
import { processDeletionJobs } from "@/lib/media/cleanup";
import {
  appendMessage,
  deleteMessage,
  editMessage,
  hideMessage,
  historyPage,
  receiptState,
  syncConversation,
  updateReceipt,
} from "@/lib/chatmesh/core/chat";
import type {
  CanonicalMessage,
  ChatErrorCode,
  ReceiptState,
  SyncPage,
} from "@/lib/chatmesh/contracts";
import {
  copyAttachmentIntentToPartition,
  meshAppRoutingEnabled,
  meshRouteErrorCode,
  recordMessageRoute,
  resolveMessageMatchId,
  withConversationRead,
  withConversationTransaction,
} from "@/lib/chatmesh/dbmesh/app-router";

export type ChatResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ChatErrorCode | "INTERNAL"; message: string };

const WARM: Partial<Record<ChatErrorCode | "INTERNAL", string>> = {
  AUTH_REQUIRED: "Log in once and you're back in.",
  AUTH_REVOKED: "This session is no longer active. Sign in again.",
  NOT_FOUND: "We couldn't find that. It may have been removed.",
  VALIDATION_ERROR: "Something looks off — check the fields and try again.",
  CONFLICT: "That already happened — refreshing should show it.",
  ROUTE_STALE: "This chat is moving. Try again in a moment.",
  RESET_REQUIRED: "This chat needs a refresh to catch up.",
  QUOTA_GUARD: "The service is at capacity right now. Try again shortly.",
  RETRY_AFTER: "Give it a moment, then try again.",
  UNAVAILABLE: "We can't reach the service right now. Your message stays pending.",
  PENDING: "Still sending — it will go out when the connection returns.",
  SAFETY_BLOCKED: "This one's off-limits for safety reasons.",
  RATE_LIMITED: "Easy there 😅 Give it a minute and try again.",
  INTERNAL: "Something broke on our side. Try again in a moment.",
};

export function chatFail(
  code: ChatErrorCode | "INTERNAL",
  message?: string,
): { ok: false; code: ChatErrorCode | "INTERNAL"; message: string } {
  return { ok: false, code, message: message ?? WARM[code] ?? WARM.INTERNAL! };
}

/** Maps a DatabaseMesh routing error to the durable-API failure contract. */
function sqlErrorFields(error: unknown): {
  error: string;
  sqlErrorClass: string;
  connectionExhaustion: boolean;
} {
  const classified = classifySqlError(error);
  return {
    error: String(error).slice(0, 300),
    sqlErrorClass: classified.className,
    connectionExhaustion:
      classified.className.includes("too_many_connections") ||
      classified.className.startsWith("connection"),
  };
}

function logServiceFailure(event: string, userId: string, error: unknown): void {
  logger.error(event, {
    requestId: newRequestId(),
    userId,
    ...sqlErrorFields(error),
  });
}

function routeFail(
  error: unknown,
): { ok: false; code: ChatErrorCode | "INTERNAL"; message: string } | null {
  const code = meshRouteErrorCode(error);
  if (!code) return null;
  if (code === "NOT_FOUND") return chatFail("NOT_FOUND");
  if (code === "AUTH_REVOKED") return chatFail("AUTH_REVOKED");
  if (code === "SAFETY_BLOCKED") return chatFail("SAFETY_BLOCKED");
  // Writer paused during transfer or partition unreachable: the client keeps the
  // operation pending and retries the same endpoint without a DATABASE_URL change.
  return chatFail("UNAVAILABLE");
}

const mediaKeySchema = z
  .string()
  .regex(
    /^chat\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+\.(jpg|jpeg|png|webp|avif|webm|ogg|mp4|m4a)$/,
  );

const sendSchema = z
  .object({
    matchId: z.string().uuid(),
    clientId: z.string().min(8).max(128),
    body: z.string().trim().max(2000).default(""),
    kind: z.enum(["text", "image", "audio"]).default("text"),
    mediaKey: mediaKeySchema.optional(),
    mediaMime: z.string().max(80).optional(),
    durationMs: z.number().int().min(0).max(600_000).optional(),
  })
  .refine((value) => value.kind === "text" || Boolean(value.mediaKey), {
    message: "Media messages need an uploaded file.",
    path: ["mediaKey"],
  })
  .refine((value) => value.kind !== "text" || value.body.length > 0, {
    message: "Type something first.",
    path: ["body"],
  });

export type SendChatInput = {
  matchId: string;
  body?: string;
  kind?: "text" | "image" | "audio";
  mediaKey?: string;
  mediaMime?: string;
  durationMs?: number;
  /** Stable client message id. Old callers pass `idempotencyKey`; both work. */
  clientId?: string;
  idempotencyKey?: string;
};

export type SentChatMessage = CanonicalMessage & {
  durability: "local_commit";
};

async function messageRouteMatch(messageId: string): Promise<string | null> {
  if (!meshAppRoutingEnabled()) return "legacy";
  return resolveMessageMatchId(messageId);
}

/** Durable send: ACK only after the message+event+inbox+outbox transaction commits. */
export async function sendChatMessage(
  userId: string,
  input: SendChatInput,
): Promise<
  ChatResult<{ message: SentChatMessage; recipientId: string; duplicate: boolean }>
> {
  const requestId = newRequestId();
  if (!(await checkLimit("message", userId))) return chatFail("RATE_LIMITED");

  const parsed = sendSchema.safeParse({
    ...input,
    clientId: input.clientId ?? input.idempotencyKey ?? crypto.randomUUID(),
  });
  if (!parsed.success) {
    return chatFail("VALIDATION_ERROR", parsed.error.issues[0]?.message);
  }
  const data = parsed.data;

  if (data.mediaKey && !data.mediaKey.startsWith(`chat/${userId}/`)) {
    return chatFail("VALIDATION_ERROR", "That attachment isn't yours. Upload it again.");
  }

  try {
    const result = await withConversationTransaction(
      data.matchId,
      async (tx) => {
        if (data.mediaKey) {
          await copyAttachmentIntentToPartition(tx, data.mediaKey, userId, data.kind);
        }
        return appendMessage(tx, { ...data, senderId: userId });
      },
      { actorId: userId },
    );
    if (result.status === "created") {
      await recordMessageRoute({
        messageId: result.message.id,
        matchId: data.matchId,
      }).catch(() => undefined);
    }

    if (result.status === "not_found") return chatFail("NOT_FOUND");
    if (result.status === "safety_blocked") return chatFail("SAFETY_BLOCKED");
    if (result.status === "conflict") {
      return chatFail("CONFLICT", "That message changed before it was retried.");
    }
    if (result.status === "invalid_attachment") {
      return chatFail(
        "VALIDATION_ERROR",
        "That attachment isn't ready. Upload it again.",
      );
    }

    if (result.status === "created") {
      logger.info("message_sent", {
        requestId,
        userId,
        matchId: data.matchId,
        sequence: result.message.sequence,
      });
    }

    return {
      ok: true,
      data: {
        message: { ...result.message, durability: "local_commit" },
        recipientId: result.recipientId,
        duplicate: result.status === "duplicate",
      },
    };
  } catch (error) {
    const routed = routeFail(error);
    if (routed) {
      logger.warn("message_send_routing_unavailable", {
        requestId,
        userId,
        ...sqlErrorFields(error),
      });
      return routed;
    }
    logger.error("message_send_failed", {
      requestId,
      userId,
      ...sqlErrorFields(error),
    });
    return chatFail("INTERNAL");
  }
}

export async function editChatMessage(
  userId: string,
  input: { messageId: string; body: string; expectedRevision?: number },
): Promise<ChatResult<{ message: CanonicalMessage; editedAt: string }>> {
  const parsed = z
    .object({
      messageId: z.string().uuid(),
      body: z.string().trim().min(1).max(2000),
      expectedRevision: z.number().int().min(1).optional(),
    })
    .safeParse(input);
  if (!parsed.success) return chatFail("VALIDATION_ERROR");

  try {
    const matchId = await messageRouteMatch(parsed.data.messageId);
    if (!matchId) return chatFail("NOT_FOUND");
    const result = await withConversationTransaction(
      matchId,
      (tx) =>
        editMessage(tx, {
          messageId: parsed.data.messageId,
          senderId: userId,
          body: parsed.data.body,
          expectedRevision: parsed.data.expectedRevision,
        }),
      { actorId: userId },
    );
    if (result.status === "not_found") return chatFail("NOT_FOUND");
    if (result.status === "safety_blocked") return chatFail("SAFETY_BLOCKED");
    if (result.status === "conflict") return chatFail("CONFLICT");
    return {
      ok: true,
      data: {
        message: result.message,
        editedAt: result.message.editedAt ?? new Date().toISOString(),
      },
    };
  } catch (error) {
    const routed = routeFail(error);
    if (routed) return routed;
    logServiceFailure("message_edit_failed", userId, error);
    return chatFail("INTERNAL");
  }
}

export async function deleteChatMessage(
  userId: string,
  input: { messageId: string },
): Promise<ChatResult<{ messageId: string; deletedAt: string }>> {
  const parsed = z.object({ messageId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return chatFail("VALIDATION_ERROR");

  try {
    const matchId = await messageRouteMatch(parsed.data.messageId);
    if (!matchId) return chatFail("NOT_FOUND");
    const result = await withConversationTransaction(
      matchId,
      (tx) => deleteMessage(tx, { messageId: parsed.data.messageId, senderId: userId }),
      { actorId: userId },
    );
    if (result.status === "not_found") return chatFail("NOT_FOUND");
    if (result.status === "safety_blocked") return chatFail("SAFETY_BLOCKED");
    if (result.status === "conflict") return chatFail("CONFLICT");

    // Best-effort immediate cleanup; the durable job remains until R2 confirms.
    void processDeletionJobs(10).catch(() => undefined);

    return {
      ok: true,
      data: {
        messageId: result.message.id,
        deletedAt: result.message.deletedAt ?? new Date().toISOString(),
      },
    };
  } catch (error) {
    const routed = routeFail(error);
    if (routed) return routed;
    logServiceFailure("message_delete_failed", userId, error);
    return chatFail("INTERNAL");
  }
}

export async function hideChatMessage(
  userId: string,
  input: { messageId: string },
): Promise<ChatResult<{ messageId: string }>> {
  const parsed = z.object({ messageId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return chatFail("VALIDATION_ERROR");

  try {
    const matchId = await messageRouteMatch(parsed.data.messageId);
    if (!matchId) return chatFail("NOT_FOUND");
    const result = await withConversationTransaction(
      matchId,
      (tx) => hideMessage(tx, { messageId: parsed.data.messageId, userId }),
      { actorId: userId, allowBlocked: true },
    );
    if (result.status === "not_found") return chatFail("NOT_FOUND");
    if (result.status === "safety_blocked") return chatFail("SAFETY_BLOCKED");
    if (result.status === "conflict") return chatFail("CONFLICT");
    return { ok: true, data: { messageId: result.message.id } };
  } catch (error) {
    const routed = routeFail(error);
    if (routed) return routed;
    logServiceFailure("message_hide_failed", userId, error);
    return chatFail("INTERNAL");
  }
}

export async function updateChatReceipt(
  userId: string,
  input: { matchId: string; kind: "delivered" | "read"; sequence?: number },
): Promise<ChatResult<{ state: ReceiptState; advanced: boolean }>> {
  const parsed = z
    .object({
      matchId: z.string().uuid(),
      kind: z.enum(["delivered", "read"]),
      sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .safeParse(input);
  if (!parsed.success) return chatFail("VALIDATION_ERROR");

  try {
    const result = await withConversationTransaction(
      parsed.data.matchId,
      (tx) =>
        updateReceipt(tx, {
          matchId: parsed.data.matchId,
          userId,
          kind: parsed.data.kind,
          sequence: parsed.data.sequence,
        }),
      { actorId: userId },
    );
    if (result.status === "not_found") return chatFail("NOT_FOUND");
    if (result.status === "safety_blocked") return chatFail("SAFETY_BLOCKED");
    return { ok: true, data: { state: result.state, advanced: result.advanced } };
  } catch (error) {
    const routed = routeFail(error);
    if (routed) return routed;
    logServiceFailure("receipt_failed", userId, error);
    return chatFail("INTERNAL");
  }
}

export async function getChatSync(
  userId: string,
  input: { matchId: string; after: number; limit?: number },
): Promise<ChatResult<SyncPage>> {
  if (!Number.isFinite(input.after) || input.after < 0)
    return chatFail("VALIDATION_ERROR");
  try {
    const page = await withConversationRead(
      input.matchId,
      (db) =>
        syncConversation(
          {
            matchId: input.matchId,
            userId,
            after: Math.floor(input.after),
            limit: input.limit,
          },
          db,
        ),
      { actorId: userId },
    );
    if (!page) return chatFail("NOT_FOUND");
    return { ok: true, data: page };
  } catch (error) {
    const routed = routeFail(error);
    if (routed) return routed;
    logServiceFailure("sync_failed", userId, error);
    return chatFail("INTERNAL");
  }
}

export async function getChatHistory(
  userId: string,
  input: { matchId: string; before?: number | null; limit?: number },
): Promise<ChatResult<{ messages: CanonicalMessage[]; hasMore: boolean }>> {
  try {
    const page = await withConversationRead(
      input.matchId,
      (db) =>
        historyPage(
          {
            matchId: input.matchId,
            userId,
            beforeSequence: input.before ?? null,
            limit: input.limit,
          },
          db,
        ),
      { actorId: userId },
    );
    if (!page) return chatFail("NOT_FOUND");
    return { ok: true, data: page };
  } catch (error) {
    const routed = routeFail(error);
    if (routed) return routed;
    logServiceFailure("history_failed", userId, error);
    return chatFail("INTERNAL");
  }
}

export async function getChatReceipts(
  userId: string,
  matchId: string,
): Promise<ChatResult<ReceiptState>> {
  try {
    const data = await withConversationRead(
      matchId,
      async (db) => {
        const { matches } = await import("@/lib/db/schema");
        const { eq } = await import("drizzle-orm");
        const [match] = await db
          .select({ userA: matches.userA, userB: matches.userB })
          .from(matches)
          .where(eq(matches.id, matchId))
          .limit(1);
        if (!match) return null;
        if (match.userA !== userId && match.userB !== userId) return null;
        const partnerId = match.userA === userId ? match.userB : match.userA;
        return receiptState(matchId, userId, partnerId, db);
      },
      { actorId: userId },
    );
    if (!data) return chatFail("NOT_FOUND");
    return { ok: true, data };
  } catch (error) {
    const routed = routeFail(error);
    if (routed) return routed;
    logServiceFailure("receipt_state_failed", userId, error);
    return chatFail("INTERNAL");
  }
}

/** Control-plane DB accessor used only for global identity/configuration routes. */
export { getDb };
