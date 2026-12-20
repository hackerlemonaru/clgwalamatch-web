import { desc } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { adminApiGuard, getAdminSession } from "@/lib/admin/access";
import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { combineAdmission } from "@/lib/chatmesh/quota/engine";
import {
  latestQuotaAssessments,
  registerNode,
  transitionNode,
} from "@/lib/chatmesh/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const registerSchema = z.object({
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
  ownerApproved: z.boolean().optional(),
  activate: z.boolean().optional(),
  reason: z.string().trim().min(3).max(500),
});

function notFound() {
  return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
}

export async function GET(request: Request) {
  const blocked = await adminApiGuard(request);
  if (blocked) return blocked;

  const db = getDb();
  const nodes = await db
    .select()
    .from(providerNodes)
    .orderBy(desc(providerNodes.priority));
  const rows = await Promise.all(
    nodes.map(async (node) => {
      const assessments = await latestQuotaAssessments(db, node.id);
      return {
        id: node.id,
        kind: node.kind,
        name: node.name,
        roles: node.roles,
        capabilities: node.capabilities,
        priority: node.priority,
        state: node.state,
        ownerApproved: node.ownerApproved,
        secretRef: node.secretRef,
        quotaScope: node.quotaScope,
        endpoint: node.endpoint,
        region: node.region,
        config: node.config,
        version: node.version,
        lastHealthyAt: node.lastHealthyAt,
        updatedAt: node.updatedAt,
        admission: combineAdmission(assessments),
        quota: assessments,
      };
    }),
  );

  return NextResponse.json(
    { ok: true, data: { nodes: rows } },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request) {
  const blocked = await adminApiGuard(request, { mutation: true });
  if (blocked) return blocked;
  const session = await getAdminSession();
  if (!session) return notFound();

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }
  const parsed = registerSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, code: "VALIDATION_FAILED", message: parsed.error.issues[0]?.message },
      { status: 400 },
    );
  }
  const input = parsed.data;
  const db = getDb();

  try {
    const node = await db.transaction(async (tx) => {
      let current = await registerNode(
        tx,
        {
          kind: input.kind,
          name: input.name,
          roles: input.roles,
          quotaScope: input.quotaScope,
          endpoint: input.endpoint ?? null,
          secretRef: input.secretRef ?? null,
          config: input.config,
          capabilities: input.capabilities,
          priority: input.priority,
          region: input.region ?? null,
          ownerApproved: input.activate ? true : (input.ownerApproved ?? false),
        },
        session.user.email,
        input.reason,
      );
      if (input.activate) {
        for (const to of ["verifying", "healthy"] as const) {
          const moved = await transitionNode(tx, {
            id: current.id,
            to,
            expectedVersion: current.version,
            actor: session.user.email,
            reason: input.reason,
          });
          if (!moved.ok) throw new Error(`transition_${moved.code}`);
          current = moved.node;
        }
      }
      return current;
    });

    return NextResponse.json({ ok: true, data: { node } });
  } catch (error) {
    const message = String(error);
    if (
      message.includes("registry_invalid_endpoint") ||
      message.includes("registry_roles_required")
    ) {
      return NextResponse.json(
        { ok: false, code: "VALIDATION_FAILED", message: "Invalid endpoint or roles." },
        { status: 400 },
      );
    }
    if (message.includes("unique")) {
      return NextResponse.json(
        {
          ok: false,
          code: "CONFLICT",
          message: "A node with that kind and name exists.",
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: false, code: "INTERNAL" }, { status: 500 });
  }
}
