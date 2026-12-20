import { createHash } from "node:crypto";

/**
 * ChatMesh contracts shared by server actions, API routes and tests.
 * These are transport-neutral: adapters map them to HTTP or server actions.
 */

export type ConversationId = string;

export type DurabilityMode = "local_commit" | "protected";

export type ChatErrorCode =
  | "AUTH_REQUIRED"
  | "AUTH_REVOKED"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "CONFLICT"
  | "ROUTE_STALE"
  | "RESET_REQUIRED"
  | "QUOTA_GUARD"
  | "RETRY_AFTER"
  | "UNAVAILABLE"
  | "PENDING"
  | "SAFETY_BLOCKED"
  | "RATE_LIMITED";

export const CHAT_ERROR_STATUS: Record<ChatErrorCode, number> = {
  AUTH_REQUIRED: 401,
  AUTH_REVOKED: 403,
  NOT_FOUND: 404,
  VALIDATION_ERROR: 400,
  CONFLICT: 409,
  ROUTE_STALE: 409,
  RESET_REQUIRED: 409,
  QUOTA_GUARD: 429,
  RETRY_AFTER: 429,
  UNAVAILABLE: 503,
  PENDING: 202,
  SAFETY_BLOCKED: 403,
  RATE_LIMITED: 429,
};

export type CanonicalMessage = {
  id: string;
  matchId: string;
  sender: string;
  clientId: string;
  sequence: number;
  revision: number;
  body: string;
  kind: "text" | "image" | "audio" | string;
  mediaKey: string | null;
  mediaMime: string | null;
  durationMs: number | null;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
};

export type EventEnvelope = {
  v: 1;
  eventId: string;
  type: string;
  conversationId: string;
  seq: number;
  entityId: string | null;
  actorId: string | null;
  revision: number;
  occurredAt: string;
  payload: Record<string, unknown>;
};

export type SyncPage =
  | { reset: false; events: EventEnvelope[]; nextCursor: number; hasMore: boolean }
  | { reset: true; nextCursor: number; snapshotRequired: true };

export type ReceiptState = {
  myReadSequence: number;
  myDeliveredSequence: number;
  partnerReadSequence: number;
  partnerDeliveredSequence: number;
};

/** Hash of the canonical payload of a mutation, used for idempotency checks. */
export function payloadHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Deterministic JSON: object keys sorted, undefined omitted. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** Message config for an attachment intent, keyed by upload kind. */
export const ATTACHMENT_LIMITS = {
  image: {
    maxBytes: 8 * 1024 * 1024,
    mimes: {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "image/avif": "avif",
    },
  },
  audio: {
    maxBytes: 4 * 1024 * 1024,
    mimes: {
      "audio/webm": "webm",
      "audio/ogg": "ogg",
      "audio/mp4": "m4a",
    },
  },
} as const;

export type AttachmentKind = keyof typeof ATTACHMENT_LIMITS;
