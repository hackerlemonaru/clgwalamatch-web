import { NextResponse } from "next/server";
import { withDbFeature } from "@/lib/db/metrics";
import { requireChatUser } from "@/lib/chatmesh/http";
import { getMatchesForUser } from "@/lib/social/queries";
import { logger } from "@/lib/observability/logger";
import {
  classifySqlError,
  emitRequestTrace,
  runWithRequestTrace,
  setTraceOutcome,
} from "@/lib/chatmesh/observability/request-trace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Authenticated inbox projection. In mesh mode reads each conversation's writer. */
export async function GET(request: Request) {
  return runWithRequestTrace(
    {
      endpoint: "GET /api/chatmesh/inbox",
      requestId: request.headers.get("x-request-id"),
    },
    async (trace) => {
      let response: NextResponse;
      try {
        response = await withDbFeature("inbox", async () => {
          const auth = await requireChatUser();
          if (!auth.ok) return auth.response;
          const rows = await getMatchesForUser(auth.userId);
          return NextResponse.json(
            { ok: true, data: { conversations: rows } },
            { headers: { "Cache-Control": "no-store" } },
          );
        });
      } catch (error) {
        if (!trace.sqlErrorClass) {
          const classified = classifySqlError(error);
          trace.sqlErrorClass = classified.className;
          if (classified.lockWaitMs !== null) {
            trace.lockWaitMs = (trace.lockWaitMs ?? 0) + classified.lockWaitMs;
          }
        }
        logger.error("inbox_request_failed", {
          requestId: trace.requestId,
          endpoint: trace.endpoint,
          sqlErrorClass: trace.sqlErrorClass,
        });
        response = NextResponse.json(
          { ok: false, code: "UNAVAILABLE", requestId: trace.requestId },
          {
            status: 500,
            headers: { "Cache-Control": "no-store" },
          },
        );
      }
      setTraceOutcome(
        trace,
        response.status,
        response.ok ? null : `http_${response.status}`,
      );
      response.headers.set("x-request-id", trace.requestId);
      emitRequestTrace(trace);
      return response;
    },
  );
}
