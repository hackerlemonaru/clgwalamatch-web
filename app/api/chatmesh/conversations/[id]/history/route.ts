import { jsonError, jsonResult, requireChatUser } from "@/lib/chatmesh/http";
import { getChatHistory } from "@/lib/chatmesh/core/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Bounded backward history: GET /api/chatmesh/conversations/:id/history?before=<seq>&limit=50 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireChatUser();
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return jsonError("VALIDATION_ERROR");

  const url = new URL(request.url);
  const beforeRaw = url.searchParams.get("before");
  const before = beforeRaw === null ? null : Number(beforeRaw);
  const limitRaw = Number(url.searchParams.get("limit") ?? "50");

  const result = await getChatHistory(auth.userId, {
    matchId: id,
    before: before !== null && Number.isFinite(before) ? before : null,
    limit: Number.isFinite(limitRaw) ? limitRaw : 50,
  });
  return jsonResult(result);
}
