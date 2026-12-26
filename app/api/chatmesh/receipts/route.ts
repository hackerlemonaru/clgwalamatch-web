import { withDbFeature } from "@/lib/db/metrics";
import { after } from "next/server";
import { jsonError, jsonResult, readJson, requireChatUser } from "@/lib/chatmesh/http";
import { getChatReceipts, updateChatReceipt } from "@/lib/chatmesh/core/service";
import { dispatchOutbox } from "@/lib/chatmesh/realtime/dispatch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Current receipt watermarks for a conversation. */
export async function GET(request: Request) {
  return withDbFeature("receipts", async () => {
    const auth = await requireChatUser();
    if (!auth.ok) return auth.response;

    const matchId = new URL(request.url).searchParams.get("matchId") ?? "";
    if (!/^[0-9a-f-]{36}$/i.test(matchId)) return jsonError("VALIDATION_ERROR");
    return jsonResult(await getChatReceipts(auth.userId, matchId));
  });
}

/**
 * Coalesced monotonic watermark: { matchId, kind: "delivered" | "read", sequence }.
 * "read" must only be sent when the thread is visible and focused and the
 * sequence has actually been rendered.
 */
export async function POST(request: Request) {
  return withDbFeature("receipts", async () => {
    const auth = await requireChatUser();
    if (!auth.ok) return auth.response;

    const body = await readJson(request);
    if (!body || typeof body !== "object") return jsonError("VALIDATION_ERROR");
    const input = body as Record<string, unknown>;

    const result = await updateChatReceipt(auth.userId, {
      matchId: typeof input.matchId === "string" ? input.matchId : "",
      kind:
        input.kind === "read"
          ? "read"
          : input.kind === "delivered"
            ? "delivered"
            : "delivered",
      sequence: typeof input.sequence === "number" ? input.sequence : undefined,
    });
    if (result.ok && result.data.advanced) {
      after(async () => {
        await withDbFeature("outbox_processing", () =>
          dispatchOutbox({ limit: 20 }),
        ).catch(() => undefined);
      });
    }
    return jsonResult(result);
  });
}
