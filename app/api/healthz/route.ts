import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { logger, newRequestId } from "@/lib/observability/logger";

export const dynamic = "force-dynamic";

/** 200 only when the app can actually reach the database. */
export async function GET() {
  const requestId = newRequestId();
  const startedAt = Date.now();

  try {
    const db = getDb();
    const result = await db.execute<{ ok: number }>(sql`select 1 as ok`);
    const rows = Array.isArray(result) ? result : [];
    const dbOk = rows.length > 0;

    logger.info("healthz", { requestId, dbOk, ms: Date.now() - startedAt });

    return Response.json(
      {
        ok: dbOk,
        app: "clgwalamatch",
        checks: { db: dbOk ? "up" : "down" },
        latencyMs: Date.now() - startedAt,
        uptimeSeconds: Math.round(process.uptime()),
        version: process.env.npm_package_version ?? "0.1.0",
      },
      {
        status: dbOk ? 200 : 503,
        headers: { "cache-control": "no-store" },
      },
    );
  } catch (error) {
    logger.error("healthz_failed", {
      requestId,
      ms: Date.now() - startedAt,
      reason: error instanceof Error ? error.name : "unknown",
    });

    return Response.json(
      {
        ok: false,
        app: "clgwalamatch",
        checks: { db: "down" },
        latencyMs: Date.now() - startedAt,
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
