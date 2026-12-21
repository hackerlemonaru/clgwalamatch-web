import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { jsonError, requireChatUser } from "@/lib/chatmesh/http";
import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { channelsFor } from "@/lib/chatmesh/realtime/channels";
import {
  buildAblyTokenRequest,
  buildSupabaseRealtimeJwt,
  signWsToken,
} from "@/lib/chatmesh/realtime/token";
import { isConversationMember } from "@/lib/chatmesh/realtime/select";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";
import { combineAdmission } from "@/lib/chatmesh/quota/engine";
import type { RealtimeClientProvider } from "@/lib/chatmesh/realtime/client-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ablyKeyForApp(appId: string): string | null {
  for (const candidate of [
    process.env.CHAT_ABLY_API_KEY,
    process.env.CHAT_ABLY_API_KEY_2,
  ]) {
    if (!candidate) continue;
    const candidateApp = candidate.split(".")[0]?.split(":")[0] ?? "";
    if (!appId || candidateApp === appId) return candidate;
  }
  return null;
}

/** Resolves a credential strictly from the node's own secretRef (no cross-account fallback). */
function nodeSecret(node: { secretRef: string | null }): string | null {
  if (!node.secretRef) return null;
  const value = process.env[node.secretRef];
  return value && value.length > 0 ? value : null;
}

/**
 * Short-lived realtime credentials for the current user:
 * - Ably: a signed TokenRequest (never the API key) scoped to the user's exact
 *   channels.
 * - Supabase: a private-channel HS256 JWT scoped to the exact channels. If the
 *   project's JWT secret is not configured, no token is issued (never public
 *   broadcast channels).
 * - Laptop WebSocket gateway: a signed token with audience, session id and
 *   channel list, refreshable through this same endpoint.
 */
export async function GET(request: Request) {
  const auth = await requireChatUser();
  if (!auth.ok) return auth.response;

  const params = new URL(request.url).searchParams;
  const providerId = params.get("provider") ?? "";
  const conversation = params.get("conversation");
  let conversationId: string | null = null;
  if (conversation) {
    if (!UUID_RE.test(conversation)) return jsonError("VALIDATION_ERROR");
    const member = await isConversationMember(conversation, auth.userId);
    if (!member) return jsonError("NOT_FOUND");
    conversationId = conversation;
  }
  const channels = channelsFor({ userId: auth.userId, conversationId });

  if (providerId.startsWith("env:")) {
    const appId = providerId.slice(4);
    const apiKey = appId ? ablyKeyForApp(appId) : (process.env.CHAT_ABLY_API_KEY ?? null);
    if (!apiKey) return jsonError("NOT_FOUND");
    try {
      const tokenRequest = buildAblyTokenRequest({
        apiKey,
        capability: Object.fromEntries(
          channels.map((channel) => [channel, ["subscribe"]]),
        ),
        clientId: `user:${auth.userId}`,
        ttlMs: 60 * 60 * 1000,
      });
      return NextResponse.json(tokenRequest, {
        headers: { "Cache-Control": "no-store" },
      });
    } catch {
      return jsonError("NOT_FOUND");
    }
  }

  if (!UUID_RE.test(providerId)) return jsonError("NOT_FOUND");
  const db = getDb();
  const [node] = await db
    .select()
    .from(providerNodes)
    .where(eq(providerNodes.id, providerId))
    .limit(1);
  if (
    !node ||
    !node.ownerApproved ||
    (node.state !== "healthy" && node.state !== "warning") ||
    !node.roles.includes("realtime")
  ) {
    return jsonError("NOT_FOUND");
  }
  const level = combineAdmission(await latestQuotaAssessments(db, node.id));
  if (level === "decline" || level === "drain" || level === "stop") {
    return jsonError("NOT_FOUND");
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
        ttlMs: 60 * 60 * 1000,
      });
      return NextResponse.json(tokenRequest, {
        headers: { "Cache-Control": "no-store" },
      });
    } catch {
      return jsonError("NOT_FOUND");
    }
  }

  if (node.kind === "supabase") {
    const jwtSecretEnv =
      typeof node.config.jwtSecretEnv === "string"
        ? node.config.jwtSecretEnv
        : "CHAT_SUPABASE_JWT_SECRET";
    const secret = process.env[jwtSecretEnv];
    if (!secret) return jsonError("NOT_FOUND");
    const token = buildSupabaseRealtimeJwt({
      userId: auth.userId,
      channels,
      secret,
      ttlSeconds: 600,
    });
    return NextResponse.json(
      { ok: true, token, expiresAt: Date.now() + 600_000, channels },
      { headers: { "Cache-Control": "no-store" } },
    );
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
        ttlSeconds: 600,
        audience,
        sessionId: auth.sessionId ?? undefined,
      });
      const payload = JSON.parse(
        Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"),
      ) as { exp?: number };
      return NextResponse.json(
        {
          ok: true,
          token,
          expiresAt:
            typeof payload.exp === "number" ? payload.exp * 1000 : Date.now() + 600_000,
          channels,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch {
      return jsonError("NOT_FOUND");
    }
  }

  return jsonError("NOT_FOUND");
}

export type { RealtimeClientProvider };
