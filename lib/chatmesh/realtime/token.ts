import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Server-side token helpers.
 *
 * - Ably: a signed TokenRequest (never the API key) scoped to specific
 *   channels and a specific clientId.
 * - Laptop WebSocket gateway: an HMAC token naming the user, the exact
 *   channels, the audience (gateway node) and the auth session id.
 * - Supabase: HS256 JWT with the user's channel list for private channels.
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
  iat?: number;
  aud?: string;
  sid?: string;
  jti?: string;
};

function wsSecret(): string {
  const key =
    process.env.CHAT_REALTIME_TOKEN_SECRET ??
    (process.env.NODE_ENV === "production"
      ? undefined
      : (process.env.BETTER_AUTH_SECRET ?? "chatmesh-local-dev-ws-token-secret"));
  if (!key) throw new Error("CHAT_REALTIME_TOKEN_SECRET is not configured");
  return key;
}

/** Separate credential namespace: realtime tokens never share the auth key in production. */
export function assertSeparatedSigningCredentials(): void {
  if (process.env.NODE_ENV !== "production") return;
  const token = process.env.CHAT_REALTIME_TOKEN_SECRET;
  const channel = process.env.CHAT_CHANNEL_SECRET;
  const auth = process.env.BETTER_AUTH_SECRET;
  if (!token || !channel) {
    throw new Error("CHAT_REALTIME_TOKEN_SECRET and CHAT_CHANNEL_SECRET are required");
  }
  if (token === auth || channel === auth || token === channel) {
    throw new Error("signing credentials must be distinct");
  }
}

export function signWsToken(input: {
  userId: string;
  channels: string[];
  ttlSeconds?: number;
  now?: number;
  audience?: string;
  sessionId?: string;
}): string {
  const nowMs = input.now ?? Date.now();
  const payload: WsTokenPayload = {
    sub: input.userId,
    ch: input.channels,
    exp: Math.floor(nowMs / 1000) + (input.ttlSeconds ?? 3600),
    iat: Math.floor(nowMs / 1000),
    jti: randomBytes(8).toString("hex"),
  };
  if (input.audience) payload.aud = input.audience;
  if (input.sessionId) payload.sid = input.sessionId;
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", wsSecret()).update(body).digest("hex");
  return `${body}.${signature}`;
}

export function verifyWsToken(
  token: string,
  nowOrOptions: number | { nowMs?: number; expectedAudience?: string } = Date.now(),
): WsTokenPayload | null {
  const nowMs =
    typeof nowOrOptions === "number" ? nowOrOptions : (nowOrOptions.nowMs ?? Date.now());
  const expectedAudience =
    typeof nowOrOptions === "object" ? nowOrOptions.expectedAudience : undefined;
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
    if (!payload || typeof payload.sub !== "string" || !Array.isArray(payload.ch)) {
      return null;
    }
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) return null;
    if (!payload.ch.every((item) => typeof item === "string")) return null;
    if (payload.ch.length > 50) return null;
    if (typeof payload.iat === "number" && payload.iat * 1000 > nowMs + 120_000)
      return null;
    if (expectedAudience !== undefined && payload.aud !== expectedAudience) return null;
    return payload;
  } catch {
    return null;
  }
}

/** HS256 JWT used for Supabase Realtime private-channel authorization. */
export function signJwtHs256(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${signature}`;
}

/**
 * Mints a short-lived Supabase Realtime JWT restricted to the user's exact
 * channel list. Returns null when no signing secret is configured; callers
 * must never fall back to public broadcast channels.
 */
export function buildSupabaseRealtimeJwt(input: {
  userId: string;
  channels: string[];
  secret: string;
  ttlSeconds?: number;
  now?: number;
}): string {
  const nowSec = Math.floor((input.now ?? Date.now()) / 1000);
  return signJwtHs256(
    {
      sub: input.userId,
      role: "authenticated",
      aud: "authenticated",
      iat: nowSec,
      exp: nowSec + (input.ttlSeconds ?? 600),
      chatmesh_channels: input.channels,
    },
    input.secret,
  );
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}
