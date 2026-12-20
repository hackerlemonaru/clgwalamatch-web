import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * Liveness only. No database query, so a 5-minute health pinger cannot keep a
 * scale-to-zero Postgres awake or burn its compute hours. Readiness (whether
 * recent real traffic actually reached the database) is `/api/readyz`.
 */
export function GET() {
  return NextResponse.json(
    {
      ok: true,
      app: "clgwalamatch",
      uptimeSeconds: Math.round(process.uptime()),
      version: process.env.npm_package_version ?? "0.1.0",
    },
    { headers: { "cache-control": "no-store" } },
  );
}
