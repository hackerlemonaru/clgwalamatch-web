import type { CachedMessage, OutboxItem, OutboxSendResult } from "./store";

/**
 * Single POST path for durable outbox replay.
 *
 * Safety rules:
 * - Always send the original `clientId` and `idempotencyKey`. The server
 *   deduplicates on `(matchId, sender, clientId)`, so replaying after an
 *   ambiguous outcome can never create a second canonical message.
 * - Only an explicit canonical ACK removes an entry from the outbox.
 * - Timeouts, network errors, incomplete 2xx bodies, auth expiry, rate limits,
 *   retry hints and 5xx are retryable. Unknown responses stay pending too.
 * - Only explicit domain rejections (validation, conflict, not found, revoked
 *   account, safety) become terminal failed entries. Those stay stored and
 *   visible; they are never silently discarded.
 */

export const OUTBOX_REQUEST_TIMEOUT_MS = 20_000;

export type PostOutboxOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

type ApiBody = {
  ok?: boolean;
  code?: string;
  message?: string;
  data?: { message?: Record<string, unknown> };
};

const PERMANENT_CODES = new Set([
  "VALIDATION_ERROR",
  "CONFLICT",
  "NOT_FOUND",
  "AUTH_REVOKED",
  "SAFETY_BLOCKED",
]);

function toCachedMessage(
  raw: Record<string, unknown>,
  fallbackClientId: string,
): CachedMessage | null {
  if (typeof raw.id !== "string" || raw.id.length === 0) return null;
  const sequence = Number(raw.sequence ?? 0);
  if (!Number.isFinite(sequence) || sequence <= 0) return null;
  const senderRaw = raw.sender ?? raw.senderId;
  const revision = Number(raw.revision ?? 1);
  return {
    id: raw.id,
    clientId:
      typeof raw.clientId === "string" && raw.clientId.length > 0
        ? raw.clientId
        : fallbackClientId,
    body: String(raw.body ?? ""),
    sender: String(senderRaw ?? ""),
    createdAt: String(raw.createdAt ?? new Date().toISOString()),
    kind: String(raw.kind ?? "text"),
    mediaKey: typeof raw.mediaKey === "string" ? raw.mediaKey : null,
    mediaMime: typeof raw.mediaMime === "string" ? raw.mediaMime : null,
    durationMs: typeof raw.durationMs === "number" ? raw.durationMs : null,
    editedAt: typeof raw.editedAt === "string" ? raw.editedAt : null,
    deletedAt: typeof raw.deletedAt === "string" ? raw.deletedAt : null,
    sequence,
    revision: Number.isFinite(revision) ? revision : 1,
  };
}

export async function postOutboxMessage(
  item: OutboxItem,
  options: PostOutboxOptions = {},
): Promise<OutboxSendResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, options.timeoutMs ?? OUTBOX_REQUEST_TIMEOUT_MS);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl("/api/chatmesh/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        matchId: item.conversationId,
        clientId: item.clientId,
        idempotencyKey: item.clientId,
        ...item.payload,
      }),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let body: ApiBody | null = null;
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (parsed && typeof parsed === "object") body = parsed as ApiBody;
    } catch {
      body = null;
    }

    if (response.ok) {
      const rawMessage = body?.data?.message;
      const message =
        rawMessage && typeof rawMessage === "object"
          ? toCachedMessage(rawMessage, item.clientId)
          : null;
      if (body?.ok === true && message) {
        return { ok: true, message };
      }
      // A 2xx without a complete canonical ACK is ambiguous: the server may
      // have committed. Keep the item pending and replay the same key.
      return {
        ok: false,
        retryable: true,
        error:
          typeof body?.message === "string" && body.message.trim().length > 0
            ? body.message
            : "The server response was incomplete. Your message will retry safely.",
      };
    }

    const code = typeof body?.code === "string" ? body.code : "";
    const serverMessage =
      typeof body?.message === "string" && body.message.trim().length > 0
        ? body.message
        : undefined;

    if (PERMANENT_CODES.has(code)) {
      return {
        ok: false,
        retryable: false,
        error: serverMessage ?? "The server rejected this message.",
      };
    }

    // 401/408/425/429/5xx, PENDING, UNAVAILABLE, QUOTA_GUARD, RETRY_AFTER,
    // RATE_LIMITED, ROUTE_STALE, RESET_REQUIRED and any unrecognized response
    // stay pending. Replaying with the original key is always safe.
    return {
      ok: false,
      retryable: true,
      error: serverMessage ?? `Request failed with status ${response.status}.`,
    };
  } catch {
    // Timeout (AbortError) or network failure: the commit outcome is unknown.
    // Keep the item pending; replay uses the same clientId/idempotencyKey.
    return { ok: false, retryable: true, error: timedOut ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}
