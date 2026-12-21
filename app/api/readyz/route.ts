import { withDbFeature } from "@/lib/db/metrics";
import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { dbActivitySnapshot, markDbProbeOk } from "@/lib/db/health";
import { getDb } from "@/lib/db";
import { pendingDeletionCount } from "@/lib/media/cleanup";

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
        const startedAt = Date.now();
        await getDb().execute(sql`select 1`);
        markDbProbeOk();
        const pendingDeletions = await pendingDeletionCount().catch(() => null);
        return NextResponse.json(
          {
            ok: true,
            db: "up",
            mode: "probe",
            latencyMs: Date.now() - startedAt,
            pendingDeletions,
          },
          { headers: { "cache-control": "no-store" } },
        );
      } catch {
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
