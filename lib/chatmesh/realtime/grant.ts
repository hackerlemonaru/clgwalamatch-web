import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Signed realtime assignment grants (B52/B54).
 *
 * An allocation is created server-side, binds the authenticated user, auth
 * session, provider node and exact channel list, and has a short bounded
 * expiry. The client must present the grant to register or renew a session
 * lease; a client can never claim another user's connection id or provider.
 */

export type AssignmentGrant = {
  v: 1;
  sub: string;
  sid: string | null;
  pid: string;
  aid: string;
  ch: string[];
  iat: number;
  exp: number;
};

const GRANT_TTL_SECONDS = 900;

function grantSecret(): string {
  const key =
    process.env.CHAT_REALTIME_TOKEN_SECRET ??
    (process.env.NODE_ENV === "production"
      ? undefined
      : (process.env.BETTER_AUTH_SECRET ?? "chatmesh-local-dev-ws-token-secret"));
  if (!key) throw new Error("CHAT_REALTIME_TOKEN_SECRET is not configured");
  return key;
}

export function signAssignmentGrant(input: {
  userId: string;
  sessionId?: string | null;
  providerId: string;
  allocationId: string;
  channels: string[];
  ttlSeconds?: number;
  now?: number;
}): { grant: string; expiresAt: number } {
  const nowMs = input.now ?? Date.now();
  const ttl = Math.max(30, Math.min(3600, input.ttlSeconds ?? GRANT_TTL_SECONDS));
  const payload: AssignmentGrant = {
    v: 1,
    sub: input.userId,
    sid: input.sessionId ?? null,
    pid: input.providerId,
    aid: input.allocationId,
    ch: input.channels.slice(0, 64),
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + ttl,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", grantSecret()).update(body).digest("hex");
  return { grant: `${body}.${signature}`, expiresAt: payload.exp * 1000 };
}

export function verifyAssignmentGrant(
  token: string,
  options: { nowMs?: number; expectedUserId?: string } = {},
): AssignmentGrant | null {
  if (typeof token !== "string") return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = createHmac("sha256", grantSecret()).update(body).digest("hex");
  if (signature.length !== expected.length) return null;
  try {
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    const payload = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8"),
    ) as AssignmentGrant;
    const nowMs = options.nowMs ?? Date.now();
    if (
      !payload ||
      payload.v !== 1 ||
      typeof payload.sub !== "string" ||
      typeof payload.pid !== "string" ||
      typeof payload.aid !== "string" ||
      !Array.isArray(payload.ch) ||
      typeof payload.exp !== "number" ||
      payload.exp * 1000 <= nowMs
    ) {
      return null;
    }
    if (options.expectedUserId && payload.sub !== options.expectedUserId) return null;
    return payload;
  } catch {
    return null;
  }
}

export function newAllocationId(): string {
  return `rtc_${randomBytes(16).toString("hex")}`;
}
