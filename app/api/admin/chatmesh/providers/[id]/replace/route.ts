import { NextResponse } from "next/server";
import { z } from "zod";
import { adminApiGuard, getAdminSession } from "@/lib/admin/access";
import { getDb } from "@/lib/db";
import { registerNode, transitionNode, verifyNode } from "@/lib/chatmesh/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const replacementSchema = z.object({
  kind: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(128),
  roles: z
    .array(
      z.enum([
        "core",
        "chat-store",
        "realtime",
        "gateway",
        "controller",
        "backup",
        "media",
      ]),
    )
    .min(1),
  quotaScope: z.string().trim().min(1).max(200),
  endpoint: z.string().trim().url().max(300).nullable().optional(),
  secretRef: z.string().trim().max(200).nullable().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  capabilities: z.record(z.string(), z.unknown()).optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  region: z.string().trim().max(80).nullable().optional(),
});

const schema = z.object({
  expectedVersion: z.number().int().min(1),
  reason: z.string().trim().min(3).max(500),
  replacement: replacementSchema,
  /**
   * Real verification evidence (credential check, capability discovery, quota
   * inspection, minimal connectivity test). Without it the replacement stays
   * in `verifying` and never receives traffic automatically.
   */
  verification: z
    .object({
      checks: z.array(z.string().trim().min(1).max(80)).min(1).max(24),
      evidence: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

/**
 * Replace a node without frontend changes: register + verify the replacement
 * and move the old node to `draining` (no new connections) atomically.
 */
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
  const input = parsed.data;
  const db = getDb();

  try {
    const result = await db.transaction(async (tx) => {
      const drained = await transitionNode(tx, {
        id,
        to: "draining",
        expectedVersion: input.expectedVersion,
        actor: session.user.email,
        reason: input.reason,
      });
      if (!drained.ok) return { ok: false as const, code: drained.code };

      let replacement = await registerNode(
        tx,
        {
          ...input.replacement,
          endpoint: input.replacement.endpoint ?? null,
          secretRef: input.replacement.secretRef ?? null,
          region: input.replacement.region ?? null,
          ownerApproved: true,
        },
        session.user.email,
        `replacement for ${id}: ${input.reason}`,
      );
      const verifying = await transitionNode(tx, {
        id: replacement.id,
        to: "verifying",
        expectedVersion: replacement.version,
        actor: session.user.email,
        reason: `replacement for ${id}: ${input.reason}`,
      });
      if (!verifying.ok) throw new Error(`transition_${verifying.code}`);
      replacement = verifying.node;

      // Never become healthy without evidence. With valid verification input
      // the replacement moves to healthy; otherwise it waits in verifying.
      if (input.verification) {
        const verified = await verifyNode(tx, {
          id: replacement.id,
          actor: session.user.email,
          checks: input.verification.checks,
          evidence: input.verification.evidence,
        });
        if (!verified.ok) throw new Error(`verify_${verified.code}`);
        replacement = verified.node;
        const promoted = await transitionNode(tx, {
          id: replacement.id,
          to: "healthy",
          expectedVersion: replacement.version,
          actor: session.user.email,
          reason: `verified replacement for ${id}: ${input.reason}`,
        });
        if (!promoted.ok) throw new Error(`transition_${promoted.code}`);
        replacement = promoted.node;
      }
      return { ok: true as const, drained: drained.node, replacement };
    });

    if (!result.ok) {
      const status = result.code === "NOT_FOUND" ? 404 : 409;
      return NextResponse.json({ ok: false, code: result.code }, { status });
    }
    return NextResponse.json({ ok: true, data: result });
  } catch (error) {
    const message = String(error);
    if (message.includes("registry_invalid_endpoint") || message.includes("unique")) {
      return NextResponse.json(
        { ok: false, code: "VALIDATION_FAILED", message: "Check the replacement node." },
        { status: 400 },
      );
    }
    return NextResponse.json({ ok: false, code: "INTERNAL" }, { status: 500 });
  }
}
