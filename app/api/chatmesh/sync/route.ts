import { withDbFeature } from "@/lib/db/metrics";
import { jsonError, jsonResult, requireChatUser } from "@/lib/chatmesh/http";
import { getChatSync } from "@/lib/chatmesh/core/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Contiguous event replay: GET /api/chatmesh/sync?conversation=...&after=<seq>
 * Returns ordered committed events after `after`, or RESET_REQUIRED.
 */
export async function GET(request: Request) {
  return withDbFeature("message_recovery", async () => {
    const auth = await requireChatUser();
    if (!auth.ok) return auth.response;

    const url = new URL(request.url);
    const conversation = url.searchParams.get("conversation") ?? "";
    if (!/^[0-9a-f-]{36}$/i.test(conversation)) return jsonError("VALIDATION_ERROR");

    const after = Number(url.searchParams.get("after") ?? "0");
    const limitRaw = Number(url.searchParams.get("limit") ?? "100");

    const result = await getChatSync(auth.userId, {
      matchId: conversation,
      after: Number.isFinite(after) ? after : 0,
      limit: Number.isFinite(limitRaw) ? limitRaw : 100,
    });
    return jsonResult(result);
  });
}
