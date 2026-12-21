import { withDbFeature } from "@/lib/db/metrics";
import { NextResponse } from "next/server";
import { jsonError, readJson, requireChatUser } from "@/lib/chatmesh/http";
import { getDb } from "@/lib/db";
import { channelsFor } from "@/lib/chatmesh/realtime/channels";
import { isConversationMember } from "@/lib/chatmesh/realtime/select";
import { allocateRealtimeSlot } from "@/lib/chatmesh/realtime/allocation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Bounded per-user allocation rate limit (B54): excessive registration or
// allocation attempts cannot mint unlimited reservations / tokens.
const ALLOC_LIMIT_PER_MINUTE = Math.max(
  5,
  Number(process.env.CHAT_REALTIME_ALLOCATIONS_PER_MINUTE ?? 60) || 60,
);
const allocWindows = new Map<string, { windowStart: number; count: number }>();
function allowAllocation(userId: string, now = Date.now()): boolean {
  const entry = allocWindows.get(userId);
  if (!entry || now - entry.windowStart >= 60_000) {
    if (allocWindows.size > 5000) {
      for (const [key, value] of allocWindows) {
        if (now - value.windowStart >= 60_000) allocWindows.delete(key);
      }
      while (allocWindows.size > 5000) {
        const oldest = allocWindows.keys().next().value;
        if (oldest === undefined) break;
        allocWindows.delete(oldest);
      }
    }
    allocWindows.set(userId, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= ALLOC_LIMIT_PER_MINUTE) return false;
  entry.count += 1;
  return true;
}

/**
 * Allocates one realtime connection + its channel budget atomically and
 * returns a signed assignment grant (B47/B53/B54). The client uses the
 * returned `connectionId`/`grant` for token refresh and session confirmation.
 */
export async function POST(request: Request) {
  return withDbFeature("session_lease", async () => {
    const auth = await requireChatUser();
    if (!auth.ok) return auth.response;
    if (!allowAllocation(auth.userId)) {
      return NextResponse.json(
        { ok: false, code: "RATE_LIMITED" },
        { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" } },
      );
    }
    const body = await readJson(request);
    if (!body || typeof body !== "object") return jsonError("VALIDATION_ERROR");
    const input = body as Record<string, unknown>;
    const providerId = typeof input.providerId === "string" ? input.providerId : "";
    if (!UUID_RE.test(providerId)) return jsonError("NOT_FOUND");

    let conversationId: string | null = null;
    if (typeof input.conversationId === "string" && input.conversationId) {
      if (!UUID_RE.test(input.conversationId)) return jsonError("VALIDATION_ERROR");
      if (!(await isConversationMember(input.conversationId, auth.userId))) {
        return jsonError("NOT_FOUND");
      }
      conversationId = input.conversationId;
    }

    const channels = channelsFor({ userId: auth.userId, conversationId });
    const result = await allocateRealtimeSlot(getDb(), {
      providerId,
      userId: auth.userId,
      sessionId: auth.sessionId,
      channels,
      ttlSeconds: 900,
    });
    if (!result.ok) {
      const status =
        result.code === "NOT_FOUND" ||
        result.code === "NOT_ELIGIBLE" ||
        result.code === "NOT_VERIFIED"
          ? 404
          : result.code === "DENIED"
            ? 403
            : 409;
      return NextResponse.json(
        { ok: false, code: result.code, level: result.level },
        { status, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      {
        ok: true,
        data: {
          providerId: result.providerNodeId,
          providerKind: result.providerKind,
          allocationId: result.allocationId,
          connectionId: result.connectionId,
          grant: result.grant,
          channels: result.channels,
          expiresAt: result.expiresAt.toISOString(),
        },
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}
