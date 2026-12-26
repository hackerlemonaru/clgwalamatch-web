import { withDbFeature } from "@/lib/db/metrics";
import { after } from "next/server";
import { jsonError, jsonResult, readJson, requireChatUser } from "@/lib/chatmesh/http";
import { sendChatMessage } from "@/lib/chatmesh/core/service";
import { dispatchOutbox } from "@/lib/chatmesh/realtime/dispatch";
import { recordPerf } from "@/lib/chatmesh/observability/perf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Durable message send. ACK only after the canonical transaction commits. */
export async function POST(request: Request) {
  const routeStarted = performance.now();
  return withDbFeature("message_sending", async () => {
    const auth = await requireChatUser();
    if (!auth.ok) return auth.response;

    const body = await readJson(request);
    if (!body || typeof body !== "object") return jsonError("VALIDATION_ERROR");
    const input = body as Record<string, unknown>;

    const result = await sendChatMessage(auth.userId, {
      matchId: typeof input.matchId === "string" ? input.matchId : "",
      clientId: typeof input.clientId === "string" ? input.clientId : undefined,
      idempotencyKey:
        typeof input.idempotencyKey === "string" ? input.idempotencyKey : undefined,
      body: typeof input.body === "string" ? input.body : "",
      kind:
        input.kind === "image" || input.kind === "audio" || input.kind === "text"
          ? input.kind
          : "text",
      mediaKey: typeof input.mediaKey === "string" ? input.mediaKey : undefined,
      mediaMime: typeof input.mediaMime === "string" ? input.mediaMime : undefined,
      durationMs: typeof input.durationMs === "number" ? input.durationMs : undefined,
    });

    const response = jsonResult(result);
    const routeMs = Math.round((performance.now() - routeStarted) * 100) / 100;
    recordPerf("message_route_total", { ms: routeMs, ok: result.ok });
    response.headers.set("server-timing", `app;dur=${routeMs}`);
    if (result.ok) {
      // Fan out the realtime hint after the response is committed; the durable
      // outbox row is retried by the maintenance job if this invocation is cut.
      after(async () => {
        await withDbFeature("outbox_processing", () =>
          dispatchOutbox({ limit: 20 }),
        ).catch(() => undefined);
      });
    }
    return response;
  });
}
