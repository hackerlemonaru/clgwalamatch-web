/**
 * ChatMesh ComputeMesh shared versioned protocol (v1).
 *
 * Used by the NOVA companion daemon (Node) and mirrored by the Android Kotlin
 * client. Every envelope is authenticated with HMAC-SHA256 and its payload is
 * encrypted with AES-256-GCM using a key derived from the shared per-node
 * pairing token. The token itself is never sent over the wire.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const PROTOCOL_NAME = "chatmesh-computemesh";
export const PROTOCOL_VERSION = 1;
export const DEFAULT_REPLAY_TOLERANCE_MS = 120_000;
export const MAX_ENVELOPE_BYTES = 6 * 1024 * 1024;

export const MESSAGE_TYPES = [
  "hello",
  "hello_ack",
  "heartbeat",
  "task_offer",
  "task_accept",
  "task_result",
  "task_error",
  "task_cancel",
  "task_progress",
  "drain",
  "pause",
  "resume",
  "ack",
  "ping",
  "pong",
  "error",
];

export const WORKLOADS = [
  "realtime-hint",
  "outbox-batch",
  "presence-typing",
  "backup-compress",
  "backup-checksum",
  "backup-encrypt",
  "backup-store",
  "image-process",
  "provider-health",
  "quota-math",
];

const MAX_PAYLOAD_BYTES = {
  "realtime-hint": 32 * 1024,
  "outbox-batch": 256 * 1024,
  "presence-typing": 8 * 1024,
  "backup-compress": 2 * 1024 * 1024,
  "backup-checksum": 2 * 1024 * 1024,
  "backup-encrypt": 2 * 1024 * 1024,
  "backup-store": 4 * 1024 * 1024,
  "image-process": 4 * 1024 * 1024,
  "provider-health": 128 * 1024,
  "quota-math": 64 * 1024,
};

/** Keys that must never appear in a phone task payload. */
const FORBIDDEN_KEYS = new Set([
  "shell",
  "cmd",
  "command",
  "exec",
  "spawn",
  "credentials",
  "credential",
  "databaseUrl",
  "database_url",
  "masterKey",
  "privateKey",
  "apiKey",
  "providerKey",
  "password",
  "secret",
  "token",
]);

function quote(value) {
  let out = '"';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

function numberString(value) {
  if (!Number.isFinite(value)) throw new Error("non_finite_number");
  if (Number.isInteger(value)) return String(value);
  return value
    .toFixed(6)
    .replace(/0+$/, "")
    .replace(/\.$/, "");
}

/** Deterministic JSON used for signing and sealing across Node and Kotlin. */
export function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return numberString(value);
  if (typeof value === "string") return quote(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${quote(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new Error("unsupported_canonical_value");
}

export function deriveTransportKey(secret) {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new Error("pairing_token_too_short");
  }
  return createHash("sha256")
    .update(`chatmesh-computemesh-transport-v1:${secret}`)
    .digest();
}

export function sealPayload(payload, secret) {
  const key = deriveTransportKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(canonicalJson(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}.${encrypted.toString("base64")}.${tag.toString("base64")}`;
}

export function openPayload(sealed, secret) {
  const parts = String(sealed ?? "").split(".");
  if (parts.length !== 3) throw new Error("invalid_sealed_payload");
  const key = deriveTransportKey(secret);
  const iv = Buffer.from(parts[0], "base64");
  const encrypted = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("invalid_sealed_payload");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    "utf8",
  );
  return JSON.parse(plaintext);
}

function signingInput(envelope) {
  return [
    envelope.v,
    envelope.type,
    envelope.id,
    envelope.ts,
    envelope.nodeId,
    envelope.nonce,
    envelope.enc,
  ].join("\n");
}

export function signEnvelope(envelope, secret) {
  const key = deriveTransportKey(secret);
  return createHmac("sha256", key)
    .update(signingInput(envelope))
    .digest("hex");
}

export function createEnvelope({ type, nodeId, payload, secret, id, now = Date.now() }) {
  if (!MESSAGE_TYPES.includes(type)) throw new Error(`unknown_message_type:${type}`);
  if (!nodeId || typeof nodeId !== "string" || nodeId.length > 64) {
    throw new Error("invalid_node_id");
  }
  const envelope = {
    v: PROTOCOL_VERSION,
    type,
    id: id ?? randomBytes(12).toString("hex"),
    ts: now,
    nodeId,
    nonce: randomBytes(16).toString("base64"),
    enc: sealPayload(payload ?? {}, secret),
  };
  envelope.hmac = signEnvelope(envelope, secret);
  return envelope;
}

export class ReplayWindow {
  constructor(toleranceMs = DEFAULT_REPLAY_TOLERANCE_MS, maxEntries = 4096) {
    this.toleranceMs = toleranceMs;
    this.maxEntries = maxEntries;
    this.seen = new Map();
  }

  checkAndStore(nonce, at = Date.now()) {
    this.prune(at);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, at);
    while (this.seen.size > this.maxEntries) {
      const first = this.seen.keys().next().value;
      if (first === undefined) break;
      this.seen.delete(first);
    }
    return true;
  }

  prune(now = Date.now()) {
    for (const [nonce, at] of this.seen) {
      if (now - at > this.toleranceMs) this.seen.delete(nonce);
    }
  }
}

export function verifyEnvelope(
  envelope,
  secret,
  { now = Date.now(), toleranceMs = DEFAULT_REPLAY_TOLERANCE_MS, replayWindow } = {},
) {
  try {
    if (!envelope || typeof envelope !== "object") {
      return { ok: false, reason: "invalid_envelope" };
    }
    if (envelope.v !== PROTOCOL_VERSION) return { ok: false, reason: "unsupported_version" };
    if (!MESSAGE_TYPES.includes(envelope.type)) {
      return { ok: false, reason: "unknown_message_type" };
    }
    if (
      typeof envelope.id !== "string" ||
      typeof envelope.nodeId !== "string" ||
      envelope.nodeId.length > 64 ||
      typeof envelope.enc !== "string" ||
      typeof envelope.nonce !== "string" ||
      typeof envelope.ts !== "number" ||
      typeof envelope.hmac !== "string"
    ) {
      return { ok: false, reason: "invalid_envelope_fields" };
    }
    if (Buffer.byteLength(JSON.stringify(envelope), "utf8") > MAX_ENVELOPE_BYTES) {
      return { ok: false, reason: "envelope_too_large" };
    }
    if (Math.abs(now - envelope.ts) > toleranceMs) {
      return { ok: false, reason: "timestamp_out_of_window" };
    }
    const expected = signEnvelope(envelope, secret);
    const left = Buffer.from(expected, "utf8");
    const right = Buffer.from(envelope.hmac, "utf8");
    if (left.length !== right.length || !timingSafeEqual(left, right)) {
      return { ok: false, reason: "bad_hmac" };
    }
    if (replayWindow && !replayWindow.checkAndStore(envelope.nonce, now)) {
      return { ok: false, reason: "replay_detected" };
    }
    const payload = openPayload(envelope.enc, secret);
    return { ok: true, payload, envelope };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message.slice(0, 80) : "verify_failed",
    };
  }
}

function findForbiddenKey(value, depth = 0) {
  if (depth > 8) return "payload_too_deep";
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) return key;
      const hit = findForbiddenKey(child, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** Validates workload payload shape/bounds before the phone executes anything. */
export function validateWorkloadPayload(workload, payload) {
  if (typeof workload !== "string" || !WORKLOADS.includes(workload)) {
    return { ok: false, error: "workload_not_allowed" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "payload_must_be_object" };
  }
  const forbidden = findForbiddenKey(payload);
  if (forbidden) return { ok: false, error: `forbidden_key:${forbidden}` };
  const bytes = Buffer.byteLength(canonicalJson(payload), "utf8");
  if (bytes > MAX_PAYLOAD_BYTES[workload]) {
    return { ok: false, error: "payload_too_large" };
  }
  if (workload === "realtime-hint") {
    const hint = payload.hint;
    if (!hint || typeof hint !== "object") return { ok: false, error: "hint_required" };
    if ("body" in hint || "text" in hint || "content" in hint) {
      return { ok: false, error: "hint_must_be_content_free" };
    }
  }
  if (
    ["backup-compress", "backup-checksum", "backup-encrypt", "backup-store", "image-process"].includes(
      workload,
    ) &&
    typeof payload.dataBase64 !== "string"
  ) {
    return { ok: false, error: "dataBase64_required" };
  }
  if (workload === "backup-encrypt") {
    if (typeof payload.keyBase64 !== "string" || payload.keyBase64.length < 16) {
      return { ok: false, error: "ephemeral_keyBase64_required" };
    }
    const key = Buffer.from(payload.keyBase64, "base64");
    if (key.length !== 32) return { ok: false, error: "key_must_be_32_bytes" };
  }
  if (workload === "outbox-batch" && !Array.isArray(payload.events)) {
    return { ok: false, error: "events_required" };
  }
  return { ok: true };
}

export function validateTaskOffer(payload) {
  if (!payload || typeof payload !== "object") return { ok: false, error: "payload_required" };
  if (typeof payload.taskId !== "string" || payload.taskId.length < 4 || payload.taskId.length > 80) {
    return { ok: false, error: "taskId_invalid" };
  }
  if (typeof payload.fencingToken !== "string" || payload.fencingToken.length < 1) {
    return { ok: false, error: "fencingToken_required" };
  }
  if (typeof payload.deadlineAt !== "number" || typeof payload.leaseUntil !== "number") {
    return { ok: false, error: "deadlines_required" };
  }
  if (typeof payload.attempt !== "number" || payload.attempt < 1) {
    return { ok: false, error: "attempt_invalid" };
  }
  return validateWorkloadPayload(payload.workload, payload.payload);
}
