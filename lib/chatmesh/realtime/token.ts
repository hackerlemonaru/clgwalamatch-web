import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Server-side token helpers.
 *
 * - Ably: a signed TokenRequest (never the API key) scoped to specific
 *   channels and a specific clientId. The client exchanges it with Ably.
 * - Laptop WebSocket gateway: an HMAC token naming the user and the exact
 *   channels this connection may subscribe to.
 */

export type AblyTokenRequest = {
  keyName: string;
  ttl: number;
  capability: string;
  clientId: string;
  timestamp: number;
  nonce: string;
  mac: string;
};

export function buildAblyTokenRequest(input: {
  apiKey: string;
  capability: Record<string, string[]>;
  clientId: string;
  ttlMs?: number;
  now?: number;
}): AblyTokenRequest {
  const separator = input.apiKey.indexOf(":");
  const keyName = separator > 0 ? input.apiKey.slice(0, separator) : "";
  const secret = separator > 0 ? input.apiKey.slice(separator + 1) : "";
  if (!keyName.includes(".") || !secret) throw new Error("invalid_ably_key");

  // Ably canonicalisation: keys and operations sorted lexicographically, no whitespace.
  const sorted: Record<string, string[]> = {};
  for (const channel of Object.keys(input.capability).sort()) {
    sorted[channel] = [...(input.capability[channel] ?? [])].sort();
  }
  const capability = JSON.stringify(sorted);
  const ttl = input.ttlMs ?? 60 * 60 * 1000;
  const timestamp = input.now ?? Date.now();
  const nonce = randomBytes(16).toString("hex");

  const mac = createHmac("sha256", secret)
    .update(
      `${keyName}\n${ttl}\n${capability}\n${input.clientId}\n${timestamp}\n${nonce}\n`,
    )
    .digest("base64");

  return {
    keyName,
    ttl,
    capability,
    clientId: input.clientId,
    timestamp,
    nonce,
    mac,
  };
}

export type WsTokenPayload = {
  sub: string;
  ch: string[];
  exp: number;
};

function wsSecret(): string {
  const key =
    process.env.CHAT_REALTIME_TOKEN_SECRET ??
    process.env.BETTER_AUTH_SECRET ??
    (process.env.NODE_ENV === "production"
      ? undefined
      : "chatmesh-local-dev-ws-token-secret");
  if (!key) throw new Error("CHAT_REALTIME_TOKEN_SECRET is not configured");
  return key;
}

export function signWsToken(input: {
  userId: string;
  channels: string[];
  ttlSeconds?: number;
  now?: number;
}): string {
  const payload: WsTokenPayload = {
    sub: input.userId,
    ch: input.channels,
    exp: Math.floor((input.now ?? Date.now()) / 1000) + (input.ttlSeconds ?? 3600),
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", wsSecret()).update(body).digest("hex");
  return `${body}.${signature}`;
}

export function verifyWsToken(
  token: string,
  nowMs: number = Date.now(),
): WsTokenPayload | null {
  if (typeof token !== "string") return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = createHmac("sha256", wsSecret()).update(body).digest("hex");
  if (signature.length !== expected.length) return null;
  try {
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    const payload = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8"),
    ) as WsTokenPayload;
    if (!payload || typeof payload.sub !== "string" || !Array.isArray(payload.ch))
      return null;
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) return null;
    if (!payload.ch.every((item) => typeof item === "string")) return null;
    return payload;
  } catch {
    return null;
  }
}
