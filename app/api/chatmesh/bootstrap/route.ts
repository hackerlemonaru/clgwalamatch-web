import { NextResponse } from "next/server";
import { jsonError, requireChatUser } from "@/lib/chatmesh/http";
import {
  buildRealtimeClientConfig,
  isConversationMember,
} from "@/lib/chatmesh/realtime/select";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Authenticated capability/config bootstrap. Advertises the dynamically
 * selected realtime providers (Ably / Supabase / laptop gateway) in failover
 * order, with signed short-lived credentials only. When no eligible provider
 * exists the client keeps bounded polling.
 */
export async function GET(request: Request) {
  const auth = await requireChatUser();
  if (!auth.ok) return auth.response;

  const conversation = new URL(request.url).searchParams.get("conversation");
  let conversationId: string | null = null;
  if (conversation) {
    if (!/^[0-9a-f-]{36}$/i.test(conversation)) return jsonError("VALIDATION_ERROR");
    const member = await isConversationMember(conversation, auth.userId);
    if (!member) return jsonError("NOT_FOUND");
    conversationId = conversation;
  }

  const realtime = await buildRealtimeClientConfig({
    userId: auth.userId,
    conversationId,
    sessionId: auth.sessionId,
  });

  return NextResponse.json(
    {
      ok: true,
      data: {
        v: 1,
        gateway: { transport: "same-origin", endpoint: "/api/chatmesh" },
        durability: "local_commit",
        realtime,
        features: {
          orderedEvents: true,
          receipts: true,
          directUpload: true,
          offlineQueue: true,
          indexedDbCache: true,
          realtime: realtime.enabled,
        },
        limits: {
          syncPage: 200,
          historyPage: 100,
          messageBodyChars: 2000,
          cachedMessagesPerConversation: 50,
          outboxItems: 50,
        },
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
