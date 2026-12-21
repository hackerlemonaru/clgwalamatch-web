import { NextResponse } from "next/server";
import { resetDbMetrics, snapshotDbMetrics } from "@/lib/db/metrics";
import { snapshotProviderMetrics } from "@/lib/chatmesh/infra/provider-metrics";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Internal feature-tagged DB metric snapshot (Task 5). Disabled (404) unless
 * CHATMESH_METRICS_TOKEN is configured; the caller must present it as a
 * bearer token. Intended for local/staging measurement, never public.
 */
export async function GET(request: Request) {
  const token = process.env.CHATMESH_METRICS_TOKEN;
  if (!token) return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
  const supplied = (request.headers.get("authorization") ?? "").replace(
    /^Bearer\s+/i,
    "",
  );
  if (supplied !== token) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
  }
  const reset = new URL(request.url).searchParams.get("reset") === "1";
  const snapshot = snapshotDbMetrics();
  if (reset) resetDbMetrics();
  return NextResponse.json(
    {
      ok: true,
      capturedAt: new Date().toISOString(),
      ...snapshot,
      providers: snapshotProviderMetrics(),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
