import { NextResponse } from "next/server";
import { z } from "zod";
import { adminApiGuard } from "@/lib/admin/access";
import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { combineAdmission } from "@/lib/chatmesh/quota/engine";
import { latestQuotaAssessments, recordQuotaSample } from "@/lib/chatmesh/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  dimension: z.string().trim().min(1).max(80),
  limit: z.number().nonnegative(),
  used: z.number().nonnegative(),
  reserved: z.number().nonnegative().optional(),
  source: z.enum(["dashboard", "meter", "estimate"]),
  measuredAt: z.string().datetime().optional(),
  resetsAt: z.string().datetime().nullable().optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const blocked = await adminApiGuard(request, { mutation: true });
  if (blocked) return blocked;

  const { id } = await context.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }
  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }

  const db = getDb();
  const [node] = await db
    .select({ id: providerNodes.id })
    .from(providerNodes)
    .where(eq(providerNodes.id, id))
    .limit(1);
  if (!node) {
    return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
  }

  await recordQuotaSample(db, id, {
    dimension: parsed.data.dimension,
    limit: parsed.data.limit,
    used: parsed.data.used,
    reserved: parsed.data.reserved ?? 0,
    source: parsed.data.source,
    measuredAt: parsed.data.measuredAt ?? new Date().toISOString(),
    resetsAt: parsed.data.resetsAt ?? null,
  });
  const assessments = await latestQuotaAssessments(db, id);
  return NextResponse.json(
    {
      ok: true,
      data: { admission: combineAdmission(assessments), quota: assessments },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
