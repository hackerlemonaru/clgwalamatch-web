import { withDbFeature } from "@/lib/db/metrics";
import { NextResponse } from "next/server";
import { and, eq, gt, isNull } from "drizzle-orm";
import { jsonError, requireChatUser } from "@/lib/chatmesh/http";
import { getDb } from "@/lib/db";
import { budgetReservations } from "@/lib/db/schema";
import { channelsFor } from "@/lib/chatmesh/realtime/channels";
import {
  buildAblyTokenRequest,
  buildSupabaseRealtimeJwt,
  signWsToken,
} from "@/lib/chatmesh/realtime/token";
import { isConversationMember } from "@/lib/chatmesh/realtime/select";
import { verifyAssignmentGrant } from "@/lib/chatmesh/realtime/grant";
import { eligibleRealtimeNode } from "@/lib/chatmesh/realtime/allocation";
import type { RealtimeClientProvider } from "@/lib/chatmesh/realtime/client-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Bounded per-user token request limiter: token minting is a quota-protected
// operation, never an unlimited credential oracle (Task 3).
const TOKEN_LIMIT_PER_MINUTE = Math.max(
  5,
  Number(process.env.CHAT_REALTIME_TOKENS_PER_MINUTE ?? 30) || 30,
);
const tokenWindows = new Map<string, { windowStart: number; count: number }>();
function allowTokenRequest(userId: string, now = Date.now()): boolean {
  const entry = tokenWindows.get(userId);
  if (!entry || now - entry.windowStart >= 60_000) {
    if (tokenWindows.size > 5000) {
      for (const [key, value] of tokenWindows) {
        if (now - value.windowStart >= 60_000) tokenWindows.delete(key);
      }
      while (tokenWindows.size > 5000) {
        const oldest = tokenWindows.keys().next().value;
        if (oldest === undefined) break;
        tokenWindows.delete(oldest);
      }
    }
    tokenWindows.set(userId, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= TOKEN_LIMIT_PER_MINUTE) return false;
  entry.count += 1;
  return true;
}

/** Resolves a credential strictly from the node's own secretRef (no fallback). */
function nodeSecret(node: { secretRef: string | null }): string | null {
  if (!node.secretRef) return null;
  const value = process.env[node.secretRef];
  return value && value.length > 0 ? value : null;
}

/** Optional test/staging override; defaults keep production TTLs unchanged. */
function realtimeTokenTtlSeconds(defaultSeconds: number): number {
  const raw = Number(process.env.CHAT_REALTIME_TOKEN_TTL_SECONDS ?? "");
  if (!Number.isFinite(raw) || raw < 30) return defaultSeconds;
  return Math.min(3600, Math.floor(raw));
}

function supabaseSigningFromNode(config: Record<string, unknown>): {
  privateJwk?: string;
  secret?: string;
  kid?: string;
  issuer?: string;
} {
  const privateJwkEnv =
    typeof config.jwtPrivateJwkEnv === "string"
      ? config.jwtPrivateJwkEnv
      : "CHAT_SUPABASE_JWT_PRIVATE_JWK";
  const kidEnv =
    typeof config.jwtKidEnv === "string" ? config.jwtKidEnv : "CHAT_SUPABASE_JWT_KID";
  const secretEnv =
    typeof config.jwtSecretEnv === "string"
      ? config.jwtSecretEnv
      : "CHAT_SUPABASE_JWT_SECRET";
  return {
    privateJwk: process.env[privateJwkEnv] || undefined,
    secret: process.env[secretEnv] || undefined,
    kid: process.env[kidEnv] || (typeof config.kid === "string" ? config.kid : undefined),
    issuer:
      process.env.CHAT_SUPABASE_JWT_ISSUER ||
      (typeof config.issuer === "string" ? config.issuer : undefined),
  };
}

/**
 * Short-lived realtime credentials for the current user.
 *
 * B46: the legacy `env:` provider path was removed. Every token request must
 * name a registered, approved, verified, healthy realtime node AND carry a
 * valid signed allocation grant with an active quota reservation (B47).
 */
export async function GET(request: Request) {
  return withDbFeature("provider_routing", async () => {
    const auth = await requireChatUser();
    if (!auth.ok) return auth.response;

    if (!allowTokenRequest(auth.userId)) {
      return NextResponse.json(
        { ok: false, code: "RATE_LIMITED" },
        { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" } },
      );
    }

    const params = new URL(request.url).searchParams;
    const providerId = params.get("provider") ?? "";
    const allocationId = params.get("allocation") ?? "";
    const grantToken = params.get("grant") ?? "";
    const conversation = params.get("conversation");
    let conversationId: string | null = null;
    if (conversation) {
      if (!UUID_RE.test(conversation)) return jsonError("VALIDATION_ERROR");
      const member = await isConversationMember(conversation, auth.userId);
      if (!member) return jsonError("NOT_FOUND");
      conversationId = conversation;
    }
    const channels = channelsFor({ userId: auth.userId, conversationId });

    if (!UUID_RE.test(providerId) || !allocationId || !grantToken) {
      return jsonError("NOT_FOUND");
    }
    const grant = verifyAssignmentGrant(grantToken, { expectedUserId: auth.userId });
    if (
      !grant ||
      grant.pid !== providerId ||
      grant.aid !== allocationId ||
      grant.ch.length !== channels.length ||
      !grant.ch.every((channel) => channels.includes(channel))
    ) {
      return jsonError("NOT_FOUND");
    }

    const db = getDb();
    const eligible = await eligibleRealtimeNode(db, providerId);
    if (!eligible.ok) return jsonError("NOT_FOUND");
    const node = eligible.node;

    const activeReservation = await db
      .select({ id: budgetReservations.id })
      .from(budgetReservations)
      .where(
        and(
          eq(budgetReservations.ref, allocationId),
          eq(budgetReservations.nodeId, node.id),
          eq(budgetReservations.dimension, "concurrent_connections"),
          isNull(budgetReservations.releasedAt),
          gt(budgetReservations.expiresAt, new Date()),
        ),
      )
      .limit(1);
    if (activeReservation.length === 0) {
      return NextResponse.json(
        { ok: false, code: "ALLOCATION_EXPIRED" },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }

    if (node.kind === "ably") {
      const apiKey = nodeSecret(node);
      if (!apiKey) return jsonError("NOT_FOUND");
      try {
        const tokenRequest = buildAblyTokenRequest({
          apiKey,
          capability: Object.fromEntries(
            channels.map((channel) => [channel, ["subscribe"]]),
          ),
          clientId: `user:${auth.userId}`,
          ttlMs: realtimeTokenTtlSeconds(3600) * 1000,
        });
        return NextResponse.json(tokenRequest, {
          headers: { "Cache-Control": "no-store" },
        });
      } catch {
        return jsonError("NOT_FOUND");
      }
    }

    if (node.kind === "supabase") {
      const signing = supabaseSigningFromNode(node.config);
      if (!signing.privateJwk && !signing.secret) return jsonError("NOT_FOUND");
      try {
        const token = buildSupabaseRealtimeJwt({
          userId: auth.userId,
          channels,
          secret: signing.secret,
          privateJwk: signing.privateJwk,
          kid: signing.kid,
          issuer: signing.issuer,
          ttlSeconds: realtimeTokenTtlSeconds(600),
          allocationId,
        });
        return NextResponse.json(
          {
            ok: true,
            token,
            expiresAt: Date.now() + realtimeTokenTtlSeconds(600) * 1000,
            channels,
            allocationId,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      } catch {
        return jsonError("NOT_FOUND");
      }
    }

    if (
      node.kind === "laptop-gateway" ||
      node.kind === "websocket" ||
      node.kind === "laptop-ws" ||
      node.kind === "cloudflare-do"
    ) {
      const audience =
        (typeof node.config.audience === "string" && node.config.audience) || node.name;
      try {
        const token = signWsToken({
          userId: auth.userId,
          channels,
          ttlSeconds: realtimeTokenTtlSeconds(600),
          audience,
          sessionId: auth.sessionId ?? undefined,
          allocationId,
        });
        const payload = JSON.parse(
          Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"),
        ) as { exp?: number };
        return NextResponse.json(
          {
            ok: true,
            token,
            allocationId,
            expiresAt:
              typeof payload.exp === "number"
                ? payload.exp * 1000
                : Date.now() + realtimeTokenTtlSeconds(600) * 1000,
            channels,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      } catch {
        return jsonError("NOT_FOUND");
      }
    }

    return jsonError("NOT_FOUND");
  });
}

export type { RealtimeClientProvider };
