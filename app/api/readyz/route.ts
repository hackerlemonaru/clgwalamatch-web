import { withDbFeature } from "@/lib/db/metrics";
import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { dbActivitySnapshot, markDbProbeOk } from "@/lib/db/health";
import { getDb } from "@/lib/db";
import { pendingDeletionCount } from "@/lib/media/cleanup";
import { recordPerf } from "@/lib/chatmesh/observability/perf";

export const dynamic = "force-dynamic";

const TRAFFIC_WINDOW_MS = 10 * 60 * 1000;

/**
 * Readiness without waking the database by default.
 *
 * - No `?probe=1`: ready when this process handled real database traffic in
 *   the last 10 minutes. An idle instance reports 503 "no_recent_traffic"
 *   rather than issuing a query just to prove it can.
 * - `?probe=1`: operator-triggered single `SELECT 1`, never scheduled.
 */
export async function GET(request: Request) {
  return withDbFeature("health_check", async () => {
    const probe = new URL(request.url).searchParams.get("probe") === "1";
    const activity = dbActivitySnapshot();

    if (probe) {
      try {
        const routeStarted = performance.now();
        const startedAt = Date.now();
        const dbStarted = performance.now();
        await getDb().execute(sql`select 1`);
        const dbMs = Math.round((performance.now() - dbStarted) * 100) / 100;
        recordPerf("readyz_db_probe", { ms: dbMs, ok: true });
        markDbProbeOk();
        const pendingStarted = performance.now();
        const pendingDeletions = await pendingDeletionCount().catch(() => null);
        const pendingMs = Math.round((performance.now() - pendingStarted) * 100) / 100;
        const totalMs = Math.round((performance.now() - routeStarted) * 100) / 100;
        return NextResponse.json(
          {
            ok: true,
            db: "up",
            mode: "probe",
            latencyMs: Date.now() - startedAt,
            pendingDeletions,
            region: process.env.VERCEL_REGION ?? null,
            timings: { dbMs, pendingDeletionsMs: pendingMs, totalMs },
          },
          {
            headers: {
              "cache-control": "no-store",
              "server-timing": `db;dur=${dbMs}, pending-deletions;dur=${pendingMs}, total;dur=${totalMs}`,
            },
          },
        );
      } catch {
        recordPerf("readyz_db_probe", { ms: 0, ok: false });
        return NextResponse.json(
          { ok: false, db: "down", mode: "probe" },
          { status: 503, headers: { "cache-control": "no-store" } },
        );
      }
    }

    const recent = Date.now() - activity.lastAttemptAt <= TRAFFIC_WINDOW_MS;
    return NextResponse.json(
      {
        ok: recent,
        db: recent ? "recent_traffic" : "no_recent_traffic",
        mode: "passive",
        lastAttemptAt: activity.lastAttemptAt || null,
        lastProbeOkAt: activity.lastProbeOkAt,
      },
      { status: recent ? 200 : 503, headers: { "cache-control": "no-store" } },
    );
  });
}
