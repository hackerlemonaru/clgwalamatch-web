import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { jsonError, requireChatUser } from "@/lib/chatmesh/http";
import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { channelsFor } from "@/lib/chatmesh/realtime/channels";
import { buildAblyTokenRequest } from "@/lib/chatmesh/realtime/token";
import { isConversationMember } from "@/lib/chatmesh/realtime/select";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";
import { combineAdmission } from "@/lib/chatmesh/quota/engine";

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

/**
 * Fresh Ably TokenRequest for the current user. The browser SDK calls this
 * (authUrl) on connect and again whenever the token needs renewal, so a nonce
 * is never replayed. Capability is limited to the user's own channel and, when
 * supplied, one conversation channel they are a member of. No secrets leave
 * the server: only a signed, short-lived TokenRequest.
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

  let apiKey: string | null = null;
  if (providerId.startsWith("env:")) {
    // Fallback mode used only before the registry is seeded.
    const appId = providerId.slice(4);
    apiKey = appId ? ablyKeyForApp(appId) : (process.env.CHAT_ABLY_API_KEY ?? null);
  } else {
    if (!UUID_RE.test(providerId)) return jsonError("NOT_FOUND");
    const db = getDb();
    const [node] = await db
      .select()
      .from(providerNodes)
      .where(eq(providerNodes.id, providerId))
      .limit(1);
    if (
      !node ||
      node.kind !== "ably" ||
      !node.ownerApproved ||
      (node.state !== "healthy" && node.state !== "warning")
    ) {
      return jsonError("NOT_FOUND");
    }
    const level = combineAdmission(await latestQuotaAssessments(db, node.id));
    if (level === "decline" || level === "drain" || level === "stop") {
      return jsonError("NOT_FOUND");
    }
    apiKey =
      (node.secretRef ? process.env[node.secretRef] : undefined) ??
      process.env.CHAT_ABLY_API_KEY ??
      null;
  }
  if (!apiKey) return jsonError("NOT_FOUND");

  const channels = channelsFor({ userId: auth.userId, conversationId });
  const capability: Record<string, string[]> = {};
  for (const channel of channels) capability[channel] = ["subscribe"];

  try {
    const tokenRequest = buildAblyTokenRequest({
      apiKey,
      capability,
      clientId: `user:${auth.userId}`,
      ttlMs: 60 * 60 * 1000,
    });
    return NextResponse.json(tokenRequest, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return jsonError("NOT_FOUND");
  }
}
