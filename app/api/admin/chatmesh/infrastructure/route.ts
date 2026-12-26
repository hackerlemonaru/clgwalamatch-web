import { NextResponse } from "next/server";
import { adminApiGuard } from "@/lib/admin/access";
import { getInfrastructureSnapshot } from "@/lib/chatmesh/infra/snapshot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Authenticated, sanitized infrastructure snapshot for the admin dashboard. */
export async function GET(request: Request) {
  const blocked = await adminApiGuard(request);
  if (blocked) return blocked;
  try {
    const snapshot = await getInfrastructureSnapshot();
    return NextResponse.json(
      { ok: true, data: snapshot },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json({ ok: false, code: "INTERNAL" }, { status: 500 });
  }
}
