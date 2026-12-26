import { NextResponse } from "next/server";
import { z } from "zod";
import { adminApiGuard, getAdminSession } from "@/lib/admin/access";
import { getDb } from "@/lib/db";
import { transitionNode } from "@/lib/chatmesh/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  to: z.enum([
    "new",
    "verifying",
    "healthy",
    "warning",
    "draining",
    "read_only",
    "quarantined",
    "retired",
  ]),
  expectedVersion: z.number().int().min(1),
  reason: z.string().trim().min(3).max(500),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const blocked = await adminApiGuard(request, { mutation: true });
  if (blocked) return blocked;
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
  }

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

  const result = await transitionNode(getDb(), {
    id,
    to: parsed.data.to,
    expectedVersion: parsed.data.expectedVersion,
    actor: session.user.email,
    reason: parsed.data.reason,
  });
  if (!result.ok) {
    const status =
      result.code === "NOT_FOUND" ? 404 : result.code === "CONFLICT" ? 409 : 422;
    return NextResponse.json(
      { ok: false, code: result.code },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  }
  return NextResponse.json(
    { ok: true, data: { node: result.node } },
    { headers: { "Cache-Control": "no-store" } },
  );
}
