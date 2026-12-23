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
  type RequestTrace,
} from "@/lib/chatmesh/observability/request-trace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Authenticated inbox projection. In mesh mode reads each conversation's writer. */
export async function GET(request: Request) {
  let capturedTrace: RequestTrace | null = null;
  try {
    return await runWithRequestTrace(
      {
        endpoint: "GET /api/chatmesh/inbox",
        requestId: request.headers.get("x-request-id"),
      },
      async (trace) => {
        capturedTrace = trace;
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
          const debug =
            process.env.CHATMESH_ENVIRONMENT === "staging"
              ? {
                  name: error instanceof Error ? error.name : typeof error,
                  message: String(error instanceof Error ? error.message : error).slice(
                    0,
                    280,
                  ),
                  code:
                    (error as { code?: unknown } | null)?.code !== undefined
                      ? String((error as { code?: unknown }).code)
                      : null,
                }
              : undefined;
          response = NextResponse.json(
            {
              ok: false,
              code: "UNAVAILABLE",
              requestId: trace.requestId,
              ...(debug ? { debug } : {}),
            },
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
        try {
          response.headers.set("x-request-id", trace.requestId);
        } catch {
          // A wrapped response may have immutable headers; keep the body.
        }
        return response;
      },
    );
  } catch (error) {
    // Last-resort guard: a failure in tracing/response plumbing must still
    // return a sanitized JSON 500 with a request id instead of a platform page.
    const activeTrace = capturedTrace as RequestTrace | null;
    let requestId = activeTrace?.requestId ?? null;
    if (!requestId) {
      const header = request.headers.get("x-request-id");
      requestId =
        header && /^[A-Za-z0-9._:-]{1,80}$/.test(header) ? header : crypto.randomUUID();
    }
    const classified = classifySqlError(error);
    try {
      if (activeTrace) {
        activeTrace.sqlErrorClass = activeTrace.sqlErrorClass ?? classified.className;
        activeTrace.status = 500;
        activeTrace.errorCode = "outer_failure";
      }
      logger.error("inbox_outer_failure", {
        requestId,
        endpoint: "GET /api/chatmesh/inbox",
        sqlErrorClass: activeTrace?.sqlErrorClass ?? classified.className,
      });
    } catch {
      // Logging must never turn a handled error into an uncaught failure.
    }
    try {
      return NextResponse.json(
        { ok: false, code: "UNAVAILABLE", requestId },
        {
          status: 500,
          headers: { "Cache-Control": "no-store", "x-request-id": requestId },
        },
      );
    } catch {
      return new Response(JSON.stringify({ ok: false, code: "UNAVAILABLE", requestId }), {
        status: 500,
        headers: { "content-type": "application/json", "x-request-id": requestId },
      });
    }
  } finally {
    const finalTrace = capturedTrace as RequestTrace | null;
    if (finalTrace) {
      try {
        emitRequestTrace(finalTrace);
      } catch {
        // Structured trace output must never fail the response.
      }
    }
  }
}
