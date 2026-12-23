import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { nodeTelemetry, providerNodes } from "@/lib/db/schema";
import { transitionNode } from "@/lib/chatmesh/registry";
import {
  desiredNodeState,
  shouldApplyState,
  type NovaHealthInput,
} from "@/lib/chatmesh/infra/nova";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bounded = (min: number, max: number) => z.number().finite().min(min).max(max);

const payloadSchema = z
  .object({
    capturedAt: z.string().datetime().optional(),
    sequence: z.number().int().min(0).max(2_000_000_000).optional(),
    agentVersion: z.string().trim().max(32).optional(),
    node: z.string().trim().min(1).max(128).optional(),
    nova: z
      .object({
        mode: z.enum(["normal", "warning", "high", "critical"]),
        availableMiB: bounded(0, 1_000_000),
        totalMiB: bounded(1, 1_000_000),
        swapUsedMiB: bounded(0, 10_000_000),
        memoryPsi: bounded(0, 100),
        ioPsi: bounded(0, 100),
        cpuPsi: bounded(0, 100),
        deferOptionalJobs: z.boolean(),
        reduceNewWorkloads: z.boolean(),
        statusAgeSeconds: bounded(0, 86_400).optional(),
      })
      .strict()
      .optional(),
    system: z
      .object({
        load1: bounded(0, 10_000),
        load5: bounded(0, 10_000),
        load15: bounded(0, 10_000),
        cpuCount: bounded(1, 1024),
        cpuTempC: bounded(-50, 150).nullable().optional(),
        ramTotalMiB: bounded(1, 10_000_000),
        ramAvailableMiB: bounded(0, 10_000_000),
        diskTotalGiB: bounded(0, 1_000_000),
        diskUsedGiB: bounded(0, 1_000_000),
        diskFreeGiB: bounded(0, 1_000_000),
        uptimeSeconds: bounded(0, 1_000_000_000),
      })
      .strict(),
    hardware: z
      .object({
        smartHealth: z.enum(["PASSED", "FAILED", "unknown"]),
        temperatureC: bounded(-50, 150).nullable().optional(),
        reallocatedSectors: bounded(0, 1_000_000).nullable().optional(),
        pendingSectors: bounded(0, 1_000_000).nullable().optional(),
        crcErrors: bounded(0, 1_000_000).nullable().optional(),
      })
      .strict(),
    network: z
      .object({
        online: z.boolean(),
        latencyMs: bounded(0, 60_000).nullable(),
        gatewayReachable: z.boolean(),
        dnsOk: z.boolean().optional(),
      })
      .strict(),
    gateway: z
      .object({
        connections: bounded(0, 1_000_000),
        rssMiB: bounded(0, 1_000_000),
        uptimeSeconds: bounded(0, 1_000_000_000),
        publishCount: bounded(0, 1_000_000_000).optional(),
        memoryMaxMiB: bounded(0, 1_000_000).optional(),
        cpuUsageNs: bounded(0, 10 ** 15).optional(),
      })
      .strict()
      .optional(),
    workloads: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(48),
            status: z.enum(["active", "idle", "deferred", "failed", "inactive"]),
            detail: z.string().trim().max(160).optional(),
          })
          .strict(),
      )
      .max(24)
      .optional(),
    computeMesh: z
      .object({
        connected: z.boolean(),
        fresh: z.boolean(),
        paused: z.boolean(),
        draining: z.boolean(),
        effectiveWorkers: bounded(0, 8).nullable(),
        throttleReason: z.string().trim().max(64).nullable(),
        queueQueued: bounded(0, 1_000_000).nullable(),
        queueOutstanding: bounded(0, 1_000_000).nullable(),
        batteryTempC: bounded(-20, 100).nullable(),
        thermalStatus: bounded(0, 6).nullable(),
        availableMemMiB: bounded(0, 1_000_000).nullable(),
        freeStorageMiB: bounded(0, 10_000_000).nullable(),
        rttMs: bounded(0, 60_000).nullable(),
        workedCompleted: bounded(0, 2_000_000_000).nullable(),
        workedFailed: bounded(0, 2_000_000_000).nullable(),
        workedRetried: bounded(0, 2_000_000_000).nullable(),
        staleResultsIgnored: bounded(0, 2_000_000_000).nullable(),
        authFailures: bounded(0, 2_000_000_000).nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function buildHealthInput(body: z.infer<typeof payloadSchema>): NovaHealthInput | null {
  if (!body.nova) return null;
  return {
    availableMiB: body.nova.availableMiB,
    totalMiB: body.nova.totalMiB,
    swapUsedMiB: body.nova.swapUsedMiB,
    memoryPsi: body.nova.memoryPsi,
    ioPsi: body.nova.ioPsi,
    cpuPsi: body.nova.cpuPsi,
    deferOptionalJobs: body.nova.deferOptionalJobs,
    reduceNewWorkloads: body.nova.reduceNewWorkloads,
    latencyMs: body.network.latencyMs,
    gatewayReachable: body.network.gatewayReachable,
    smartHealth: body.hardware.smartHealth,
  };
}

/**
 * Node telemetry ingest. Used by the NOVA laptop agent. Authenticated with the
 * node's own shared secret (from its secretRef), scoped to one registered
 * laptop/gateway node. The route stores only the bounded, sanitized schema and
 * applies state changes with hysteresis; it never accepts credentials, paths or
 * arbitrary provider configuration.
 */
export async function POST(request: Request) {
  const nodeName =
    request.headers.get("x-chatmesh-node")?.trim() ||
    new URL(request.url).searchParams.get("node") ||
    "";
  const authorization = request.headers.get("authorization") ?? "";
  const supplied = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : (request.headers.get("x-chatmesh-node-secret") ?? "");
  if (!nodeName || !supplied) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }
  const parsed = payloadSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, code: "VALIDATION_FAILED", message: parsed.error.issues[0]?.message },
      { status: 400 },
    );
  }
  const body = parsed.data;
  if (body.node && body.node !== nodeName) {
    return NextResponse.json({ ok: false, code: "VALIDATION_FAILED" }, { status: 400 });
  }
  const health = buildHealthInput(body);
  if (!health) {
    return NextResponse.json(
      { ok: false, code: "VALIDATION_FAILED", message: "nova status required" },
      { status: 400 },
    );
  }

  const db = getDb();
  const [node] = await db
    .select()
    .from(providerNodes)
    .where(eq(providerNodes.name, nodeName))
    .limit(1);
  if (
    !node ||
    !["laptop-gateway", "websocket", "laptop-ws"].includes(node.kind) ||
    !node.roles.includes("realtime")
  ) {
    return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 404 });
  }
  const expected =
    (node.secretRef ? process.env[node.secretRef] : undefined) ??
    process.env.CHATMESH_LAPTOP_NODE_SECRET ??
    "";
  if (!expected || !safeEqual(supplied, expected)) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401 });
  }

  const now = new Date();
  let capturedAt = now;
  if (body.capturedAt) {
    const candidate = new Date(body.capturedAt);
    // Accept small clock skew, clamp old/future timestamps.
    if (
      candidate.getTime() > now.getTime() - 60 * 60_000 &&
      candidate.getTime() < now.getTime() + 5 * 60_000
    ) {
      capturedAt = candidate;
    }
  }
  const desired = desiredNodeState(health);

  // Telemetry ordering/replay protection: sequence must increase and an old
  // capturedAt must not be replayed as fresh state.
  const [latest] = await db
    .select({ capturedAt: nodeTelemetry.capturedAt, sequence: nodeTelemetry.sequence })
    .from(nodeTelemetry)
    .where(eq(nodeTelemetry.nodeId, node.id))
    .orderBy(desc(nodeTelemetry.capturedAt))
    .limit(1);
  if (latest) {
    if (capturedAt.getTime() < latest.capturedAt.getTime() - 30_000) {
      return NextResponse.json(
        { ok: false, code: "STALE_TELEMETRY" },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (
      typeof body.sequence === "number" &&
      typeof latest.sequence === "number" &&
      body.sequence <= latest.sequence
    ) {
      return NextResponse.json(
        { ok: false, code: "DUPLICATE_TELEMETRY" },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
  }

  const previous = await db
    .select({ state: nodeTelemetry.state, capturedAt: nodeTelemetry.capturedAt })
    .from(nodeTelemetry)
    .where(eq(nodeTelemetry.nodeId, node.id))
    .orderBy(desc(nodeTelemetry.capturedAt))
    .limit(6);

  const recent = [{ state: desired.state, capturedAt }, ...previous];
  const decision = shouldApplyState({
    current: node.state as Parameters<typeof shouldApplyState>[0]["current"],
    desired: desired.state,
    recent,
    now,
  });

  const storedPayload = {
    ...body,
    node: node.name,
    recommendation: { state: desired.state, reason: desired.reason },
  };

  await db.insert(nodeTelemetry).values({
    nodeId: node.id,
    capturedAt,
    reportedAt: now,
    sequence: body.sequence ?? null,
    state: desired.state,
    payload: storedPayload as unknown as Record<string, unknown>,
  });

  let resultingState = node.state;
  if (decision.apply && decision.to) {
    const moved = await transitionNode(db, {
      id: node.id,
      to: decision.to,
      expectedVersion: node.version,
      actor: "system:nova-agent",
      reason: `nova telemetry: ${desired.reason} (${decision.reason})`,
    });
    if (moved.ok) resultingState = moved.node.state;
  }

  return NextResponse.json(
    {
      ok: true,
      data: {
        accepted: true,
        observedState: desired.state,
        reason: desired.reason,
        nodeState: resultingState,
        transition: decision.apply && decision.to ? decision.to : null,
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
