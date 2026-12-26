import { withDbFeature } from "@/lib/db/metrics";
import { NextResponse } from "next/server";
import { jsonError, readJson, requireChatUser } from "@/lib/chatmesh/http";
import { getDb } from "@/lib/db";
import { channelsFor } from "@/lib/chatmesh/realtime/channels";
import { isConversationMember } from "@/lib/chatmesh/realtime/select";
import { verifyAssignmentGrant } from "@/lib/chatmesh/realtime/grant";
import {
  confirmRealtimeLease,
  eligibleRealtimeNode,
  releaseRealtimeAllocation,
} from "@/lib/chatmesh/realtime/allocation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Realtime session lease registry.
 *
 * B52/B53/B54: only a server-issued signed grant + active quota reservation
 * can activate a lease, the provider must still be approved, verified and
 * eligible, and a connection id owned by another user is rejected.
 */
export async function POST(request: Request) {
  return withDbFeature("session_lease", async () => {
    const auth = await requireChatUser();
    if (!auth.ok) return auth.response;
    const body = await readJson(request);
    if (!body || typeof body !== "object") return jsonError("VALIDATION_ERROR");
    const input = body as Record<string, unknown>;
    const providerId = typeof input.providerId === "string" ? input.providerId : "";
    const connectionId =
      typeof input.connectionId === "string" ? input.connectionId.slice(0, 100) : "";
    const grantToken = typeof input.grant === "string" ? input.grant : "";
    if (!UUID_RE.test(providerId) || !connectionId || !grantToken) {
      return jsonError("VALIDATION_ERROR");
    }

    let conversationId: string | null = null;
    if (typeof input.conversationId === "string" && input.conversationId) {
      if (!UUID_RE.test(input.conversationId)) return jsonError("VALIDATION_ERROR");
      if (!(await isConversationMember(input.conversationId, auth.userId))) {
        return jsonError("NOT_FOUND");
      }
      conversationId = input.conversationId;
    }

    const db = getDb();
    const eligible = await eligibleRealtimeNode(db, providerId);
    if (!eligible.ok) return jsonError("NOT_FOUND");

    const verified = verifyAssignmentGrant(grantToken, { expectedUserId: auth.userId });
    if (!verified) return jsonError("NOT_FOUND");
    const channels = channelsFor({ userId: auth.userId, conversationId });
    const result = await confirmRealtimeLease(db, {
      userId: auth.userId,
      sessionId: auth.sessionId,
      providerId,
      connectionId,
      grant: verified,
      channels,
      ttlSeconds: 900,
    });
    if (!result.ok) {
      const status =
        result.code === "TOO_MANY_CONNECTIONS" ||
        result.code === "CONNECTION_OWNERSHIP_CONFLICT"
          ? 409
          : 403;
      return NextResponse.json(
        { ok: false, code: result.code },
        { status, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      {
        ok: true,
        data: {
          id: result.session.id,
          connectionId: result.session.connectionId,
          channels: result.session.channels,
          expiresAt: result.session.expiresAt,
        },
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}

export async function DELETE(request: Request) {
  const auth = await requireChatUser();
  if (!auth.ok) return auth.response;
  const body = await readJson(request);
  const connectionId =
    body &&
    typeof body === "object" &&
    typeof (body as Record<string, unknown>).connectionId === "string"
      ? ((body as Record<string, unknown>).connectionId as string).slice(0, 100)
      : "";
  if (!connectionId) return jsonError("VALIDATION_ERROR");
  const result = await releaseRealtimeAllocation(getDb(), {
    userId: auth.userId,
    connectionId,
  });
  return NextResponse.json(
    { ok: true, data: { closed: result.released ? 1 : 0 } },
    { headers: { "Cache-Control": "no-store" } },
  );
}
