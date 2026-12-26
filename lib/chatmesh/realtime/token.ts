import {
  createHmac,
  createPrivateKey,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
} from "node:crypto";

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
  /** Server allocation id bound to the quota reservation (B54). */
  aid?: string;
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
  allocationId?: string;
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
  if (input.allocationId) payload.aid = input.allocationId;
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
 * ES256 JWT (Supabase asymmetric signing key / third-party JWT mechanism).
 * The private JWK stays in the server environment; Supabase verifies tokens
 * through the project's signing keys or a registered JWKS endpoint.
 */
export function signJwtEs256(
  payload: Record<string, unknown>,
  privateJwk: string | Record<string, unknown>,
  kid?: string,
): string {
  const header: Record<string, unknown> = { alg: "ES256", typ: "JWT" };
  if (kid) header.kid = kid;
  const headerB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
  const bodyB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const key = createPrivateKey({
    key: typeof privateJwk === "string" ? JSON.parse(privateJwk) : privateJwk,
    format: "jwk",
  });
  const signature = cryptoSign("sha256", Buffer.from(`${headerB64}.${bodyB64}`), {
    key,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${headerB64}.${bodyB64}.${signature}`;
}

/**
 * Mints a short-lived Supabase Realtime JWT restricted to the user's exact
 * channel list. Prefers the modern ES256 asymmetric signing key when a
 * private JWK is configured (kid required for JWKS verification); falls back
 * to the legacy HS256 secret only when explicitly configured. Never falls back
 * to public broadcast channels.
 */
export function buildSupabaseRealtimeJwt(input: {
  userId: string;
  channels: string[];
  secret?: string;
  privateJwk?: string | Record<string, unknown>;
  kid?: string;
  issuer?: string;
  ttlSeconds?: number;
  now?: number;
  allocationId?: string;
}): string {
  const nowSec = Math.floor((input.now ?? Date.now()) / 1000);
  const claims: Record<string, unknown> = {
    sub: input.userId,
    role: "authenticated",
    aud: "authenticated",
    iat: nowSec,
    exp: nowSec + (input.ttlSeconds ?? 600),
    chatmesh_channels: input.channels,
  };
  if (input.issuer) claims.iss = input.issuer;
  if (input.allocationId) claims.chatmesh_allocation = input.allocationId;
  if (input.privateJwk) {
    return signJwtEs256(claims, input.privateJwk, input.kid);
  }
  if (input.secret) return signJwtHs256(claims, input.secret);
  throw new Error("SUPABASE_SIGNING_NOT_CONFIGURED");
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
