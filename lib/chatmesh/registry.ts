import { and, desc, eq, sql } from "drizzle-orm";
import { createHmac } from "node:crypto";
import type { Database } from "@/lib/db";
import {
  adminAuditLog,
  budgetReservations,
  providerNodes,
  providerQuotaSamples,
} from "@/lib/db/schema";
import {
  assessQuota,
  canTransition,
  resolveQuotaThresholds,
  type NodeState,
  type QuotaAssessment,
  type QuotaMetricKind,
  type QuotaSample,
} from "@/lib/chatmesh/quota/engine";

/**
 * Runtime provider registry.
 *
 * One authoritative registry lives in the core database. Controllers read a
 * signed snapshot through the same contract; no controller keeps a writable
 * copy. Rows contain immutable UUIDs and secret *references* only.
 */

export type NodeRole =
  | "core"
  | "chat-store"
  | "realtime"
  | "gateway"
  | "controller"
  | "backup"
  | "media"
  | "compute";

export type RegisterNodeInput = {
  kind: string;
  name: string;
  roles: NodeRole[];
  capabilities?: Record<string, unknown>;
  priority?: number;
  secretRef?: string | null;
  quotaScope: string;
  endpoint?: string | null;
  region?: string | null;
  schemaVersion?: number;
  config?: Record<string, unknown>;
  ownerApproved?: boolean;
};

type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

function assertSafeEndpoint(endpoint: string | null | undefined): string | null {
  if (!endpoint) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("registry_invalid_endpoint");
  }
  if (url.protocol !== "https:" && url.protocol !== "wss:") {
    throw new Error("registry_invalid_endpoint");
  }
  const host = url.hostname.toLowerCase();
  const privateHost =
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (privateHost) throw new Error("registry_invalid_endpoint");
  return url.toString();
}

export async function registerNode(
  db: Executor,
  input: RegisterNodeInput,
  actor: string,
  reason: string,
) {
  const roles = [...new Set(input.roles)];
  if (roles.length === 0) throw new Error("registry_roles_required");

  const [node] = await db
    .insert(providerNodes)
    .values({
      kind: input.kind.trim(),
      name: input.name.trim(),
      roles,
      capabilities: input.capabilities ?? {},
      priority: input.priority ?? 100,
      secretRef: input.secretRef ?? null,
      quotaScope: input.quotaScope,
      endpoint: assertSafeEndpoint(input.endpoint),
      region: input.region ?? null,
      schemaVersion: input.schemaVersion ?? 1,
      config: input.config ?? {},
      ownerApproved: input.ownerApproved ?? false,
      state: "new",
    })
    .returning();

  if (!node) throw new Error("registry_register_failed");

  await db.insert(adminAuditLog).values({
    adminEmail: actor,
    action: "provider_node.registered",
    details: { nodeId: node.id, kind: node.kind, roles, reason },
  });

  return node;
}

/**
 * Records independent verification evidence (credential, capability, quota and
 * connectivity checks). A node cannot move verifying -> healthy without this.
 */
export async function verifyNode(
  db: Executor,
  input: {
    id: string;
    actor: string;
    checks: string[];
    evidence?: Record<string, unknown>;
  },
) {
  const [current] = await db
    .select()
    .from(providerNodes)
    .where(eq(providerNodes.id, input.id))
    .limit(1);
  if (!current) return { ok: false as const, code: "NOT_FOUND" as const };
  if (!Array.isArray(input.checks) || input.checks.length === 0) {
    return { ok: false as const, code: "VERIFICATION_EVIDENCE_REQUIRED" as const };
  }
  const verification = {
    checks: input.checks.map((check) => String(check).slice(0, 80)).slice(0, 24),
    evidence: input.evidence ?? {},
    verifiedAt: new Date().toISOString(),
    verifiedBy: input.actor,
  };
  const capabilities = {
    ...(current.capabilities ?? {}),
    verification,
  };
  const [updated] = await db
    .update(providerNodes)
    .set({
      verifiedAt: new Date(),
      verifiedBy: input.actor,
      capabilities,
      version: current.version + 1,
    })
    .where(
      and(eq(providerNodes.id, input.id), eq(providerNodes.version, current.version)),
    )
    .returning();
  if (!updated) return { ok: false as const, code: "CONFLICT" as const };
  await db.insert(adminAuditLog).values({
    adminEmail: input.actor,
    action: "provider_node.verified",
    details: { nodeId: input.id, checks: verification.checks },
  });
  return { ok: true as const, node: updated };
}

export type TransitionResult =
  | { ok: true; node: typeof providerNodes.$inferSelect }
  | {
      ok: false;
      code:
        | "NOT_FOUND"
        | "CONFLICT"
        | "INVALID_TRANSITION"
        | "VERIFICATION_REQUIRED"
        | "OPERATOR_OWNER_ONLY";
    };

/** State change with version CAS; conflicting concurrent changes are rejected. */
export async function transitionNode(
  db: Executor,
  input: {
    id: string;
    to: NodeState;
    expectedVersion: number;
    actor: string;
    reason: string;
  },
): Promise<TransitionResult> {
  const [current] = await db
    .select()
    .from(providerNodes)
    .where(eq(providerNodes.id, input.id))
    .limit(1);
  if (!current) return { ok: false, code: "NOT_FOUND" };
  if (current.version !== input.expectedVersion) return { ok: false, code: "CONFLICT" };
  if (!canTransition(current.state as NodeState, input.to)) {
    return { ok: false, code: "INVALID_TRANSITION" };
  }
  // A newly added/replacement node must pass explicit verification first.
  if (input.to === "healthy" && current.state === "verifying" && !current.verifiedAt) {
    return { ok: false, code: "VERIFICATION_REQUIRED" };
  }
  // Telemetry must never override an operator-owned locked state.
  if (
    input.actor.startsWith("system:nova-agent") &&
    ["read_only", "quarantined", "retired"].includes(current.state)
  ) {
    return { ok: false, code: "OPERATOR_OWNER_ONLY" };
  }

  const [updated] = await db
    .update(providerNodes)
    .set({
      state: input.to,
      version: current.version + 1,
      lastHealthyAt: input.to === "healthy" ? new Date() : current.lastHealthyAt,
      quarantineReason:
        input.to === "quarantined" ? (input.reason.slice(0, 200) ?? null) : null,
    })
    .where(
      and(
        eq(providerNodes.id, input.id),
        eq(providerNodes.version, input.expectedVersion),
      ),
    )
    .returning();

  if (!updated) return { ok: false, code: "CONFLICT" };

  await db.insert(adminAuditLog).values({
    adminEmail: input.actor,
    action: "provider_node.transition",
    details: {
      nodeId: input.id,
      from: current.state,
      to: input.to,
      reason: input.reason,
    },
  });

  return { ok: true, node: updated };
}

export async function recordQuotaSample(
  db: Executor,
  nodeId: string,
  sample: QuotaSample,
): Promise<void> {
  const unknown =
    sample.unknown === true ||
    sample.source === "unknown" ||
    sample.used === null ||
    sample.used === undefined;
  await db.insert(providerQuotaSamples).values({
    nodeId,
    dimension: sample.dimension,
    limitValue: sample.limit,
    usedValue: unknown ? null : sample.used,
    reservedValue: sample.reserved,
    source: sample.source,
    unknown,
    confidence: sample.confidence ?? null,
    metricKind: sample.metricKind ?? "cumulative",
    notes: sample.notes ? String(sample.notes).slice(0, 500) : null,
    measuredAt: new Date(sample.measuredAt),
    resetsAt: sample.resetsAt ? new Date(sample.resetsAt) : null,
  });
}

export async function latestQuotaAssessments(
  db: Executor,
  nodeId: string,
  now: Date = new Date(),
): Promise<QuotaAssessment[]> {
  const rowsRaw = await db.execute(sql`
    select dimension, limit_value, used_value, reserved_value, source, unknown,
           confidence, metric_kind, notes, measured_at, resets_at, rn
    from (
      select s.*,
             row_number() over (partition by dimension order by measured_at desc, id desc) as rn
      from provider_quota_samples s
      where node_id = ${nodeId}::uuid
    ) latest
    where rn <= 2
    order by dimension, rn asc
  `);
  const rows = (
    Array.isArray(rowsRaw)
      ? rowsRaw
      : ((rowsRaw as unknown as { rows?: unknown[] }).rows ?? [])
  ) as Array<{
    dimension: string;
    limit_value: number | string;
    used_value: number | string | null;
    reserved_value: number | string;
    source: string;
    unknown: boolean;
    confidence: number | string | null;
    metric_kind: string;
    notes: string | null;
    measured_at: Date | string;
    resets_at: Date | string | null;
    rn: number | string;
  }>;

  const byDimension = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byDimension.get(row.dimension) ?? [];
    list.push(row);
    byDimension.set(row.dimension, list);
  }
  const thresholds = resolveQuotaThresholds();
  const assessments: QuotaAssessment[] = [];
  for (const [dimension, list] of byDimension) {
    const current = list[0]!;
    const previous = list.find((row) => Number(row.rn) === 2) ?? null;
    const currentMeasuredAt =
      current.measured_at instanceof Date
        ? current.measured_at.toISOString()
        : new Date(current.measured_at).toISOString();
    const previousSample =
      previous && previous.used_value !== null
        ? {
            used: Number(previous.used_value),
            measuredAt:
              previous.measured_at instanceof Date
                ? previous.measured_at.toISOString()
                : new Date(previous.measured_at).toISOString(),
          }
        : null;
    const usedValue =
      current.unknown || current.used_value === null ? null : Number(current.used_value);
    assessments.push(
      assessQuota(
        {
          dimension,
          limit: Number(current.limit_value),
          used: usedValue,
          reserved: Number(current.reserved_value),
          source: current.source as QuotaSample["source"],
          measuredAt: currentMeasuredAt,
          resetsAt: current.resets_at
            ? current.resets_at instanceof Date
              ? current.resets_at.toISOString()
              : new Date(current.resets_at).toISOString()
            : null,
          unknown: Boolean(current.unknown),
          confidence: current.confidence === null ? null : Number(current.confidence),
          metricKind: (current.metric_kind as QuotaMetricKind) ?? "cumulative",
          notes: current.notes ?? null,
          previous: previousSample,
        },
        now,
        thresholds,
      ),
    );
  }
  return assessments;
}

export type ReservationResult =
  | { ok: true; reservationId: string; remainingAfter: number }
  | {
      ok: false;
      code:
        | "NOT_FOUND"
        | "NO_QUOTA_SAMPLE"
        | "UNKNOWN_USAGE"
        | "DENIED"
        | "INSUFFICIENT_BUDGET";
      level?: string;
    };

/**
 * Atomic quota reservation. Locks the (node, dimension) advisory key inside a
 * transaction, recomputes active reservations and the latest assessment, then
 * inserts only when the budget (including reserve) actually remains.
 */
export async function reserveBudget(
  db: Database,
  input: {
    nodeId: string;
    dimension: string;
    amount: number;
    workload: string;
    ttlMs?: number;
  },
): Promise<ReservationResult> {
  if (!(input.amount > 0) || !Number.isFinite(input.amount)) {
    return { ok: false, code: "INSUFFICIENT_BUDGET" };
  }
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`quota:${input.nodeId}:${input.dimension}`}))`,
    );
    const [node] = await tx
      .select({ id: providerNodes.id })
      .from(providerNodes)
      .where(eq(providerNodes.id, input.nodeId))
      .limit(1);
    if (!node) return { ok: false as const, code: "NOT_FOUND" as const };
    const assessments = await latestQuotaAssessments(
      tx as unknown as Executor,
      input.nodeId,
    );
    const assessment = assessments.find((item) => item.dimension === input.dimension);
    if (!assessment) return { ok: false as const, code: "NO_QUOTA_SAMPLE" as const };
    if (assessment.unknown) return { ok: false as const, code: "UNKNOWN_USAGE" as const };
    if (
      assessment.level === "decline" ||
      assessment.level === "drain" ||
      assessment.level === "stop"
    ) {
      return { ok: false as const, code: "DENIED" as const, level: assessment.level };
    }
    const activeRows = await tx.execute(sql`
      select coalesce(sum(amount), 0)::double precision as reserved
      from budget_reservations
      where node_id = ${input.nodeId}::uuid
        and dimension = ${input.dimension}
        and expires_at > now()
    `);
    const row = (
      Array.isArray(activeRows)
        ? activeRows[0]
        : (activeRows as { rows?: unknown[] }).rows?.[0]
    ) as { reserved?: number | string } | undefined;
    const activeReserved = Number(row?.reserved ?? 0);
    const usable = assessment.usableRemaining;
    if (usable === null) return { ok: false as const, code: "UNKNOWN_USAGE" as const };
    // usableRemaining already subtracts sample.reserved (budget_reservations at
    // sampling time is separate); subtract live active reservations as well so
    // concurrent reservations cannot double-spend. Cap by the base remaining.
    const base = usable + 0; // remaining after limit/used/reserve only
    const remainingAfter = base - activeReserved - input.amount;
    if (remainingAfter < 0) {
      return { ok: false as const, code: "INSUFFICIENT_BUDGET" as const };
    }
    const expiresAt = new Date(Date.now() + (input.ttlMs ?? 15 * 60_000));
    const [inserted] = await tx
      .insert(budgetReservations)
      .values({
        nodeId: input.nodeId,
        dimension: input.dimension,
        amount: input.amount,
        workload: input.workload,
        expiresAt,
      })
      .returning({ id: budgetReservations.id });
    return {
      ok: true as const,
      reservationId: inserted!.id,
      remainingAfter,
    };
  });
}

/** Safe snapshot for controller/gateway caches: no secret references. */
export type SafeNodeSnapshot = {
  id: string;
  kind: string;
  name: string;
  roles: string[];
  capabilities: Record<string, unknown>;
  priority: number;
  state: string;
  ownerApproved: boolean;
  quotaScope: string;
  endpoint: string | null;
  region: string | null;
  schemaVersion: number;
  version: number;
};

export async function listSafeNodes(db: Executor): Promise<SafeNodeSnapshot[]> {
  const rows = await db
    .select()
    .from(providerNodes)
    .orderBy(desc(providerNodes.priority));
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    name: row.name,
    roles: row.roles,
    capabilities: row.capabilities,
    priority: row.priority,
    state: row.state,
    ownerApproved: row.ownerApproved,
    quotaScope: row.quotaScope,
    endpoint: row.endpoint,
    region: row.region,
    schemaVersion: row.schemaVersion,
    version: row.version,
  }));
}

/**
 * Optional HMAC signature over a snapshot. When no signing key is configured
 * the snapshot is returned unsigned and marked so; callers must not treat an
 * unsigned snapshot as trusted config.
 */
export function signSnapshot(
  snapshot: { version: number; nodes: SafeNodeSnapshot[]; issuedAt: string },
  signingKeyRef: string | undefined,
): { snapshot: unknown; signature: string | null; signed: boolean } {
  const key = signingKeyRef ? process.env[signingKeyRef] : undefined;
  if (!key) return { snapshot, signature: null, signed: false };
  const body = JSON.stringify(snapshot);
  const signature = createHmac("sha256", key).update(body).digest("hex");
  return { snapshot, signature, signed: true };
}
