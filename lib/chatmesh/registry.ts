import { and, desc, eq, sql } from "drizzle-orm";
import { createHmac } from "node:crypto";
import type { Database } from "@/lib/db";
import { adminAuditLog, providerNodes, providerQuotaSamples } from "@/lib/db/schema";
import {
  assessQuota,
  canTransition,
  type NodeState,
  type QuotaAssessment,
  type QuotaSample,
} from "@/lib/chatmesh/quota/engine";

/**
 * Runtime provider registry.
 *
 * One authoritative registry lives in the core database. Controllers (CF-A,
 * CF-B, laptop) will read/write it through the same contract with CAS on
 * `version`; no controller keeps its own writable copy. Rows contain immutable
 * UUIDs and secret *references* only, never secret values.
 */

export type NodeRole =
  "core" | "chat-store" | "realtime" | "gateway" | "controller" | "backup" | "media";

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
  // Registration must not become an SSRF pivot into private networks.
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

export type TransitionResult =
  | { ok: true; node: typeof providerNodes.$inferSelect }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "INVALID_TRANSITION" };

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

  const [updated] = await db
    .update(providerNodes)
    .set({
      state: input.to,
      version: current.version + 1,
      lastHealthyAt: input.to === "healthy" ? new Date() : current.lastHealthyAt,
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
  await db.insert(providerQuotaSamples).values({
    nodeId,
    dimension: sample.dimension,
    limitValue: sample.limit,
    usedValue: sample.used,
    reservedValue: sample.reserved,
    source: sample.source,
    measuredAt: new Date(sample.measuredAt),
    resetsAt: sample.resetsAt ? new Date(sample.resetsAt) : null,
  });
}

export async function latestQuotaAssessments(
  db: Executor,
  nodeId: string,
  now: Date = new Date(),
): Promise<QuotaAssessment[]> {
  const rows = await db
    .select({
      dimension: providerQuotaSamples.dimension,
      limit: providerQuotaSamples.limitValue,
      used: providerQuotaSamples.usedValue,
      reserved: providerQuotaSamples.reservedValue,
      source: providerQuotaSamples.source,
      measuredAt: providerQuotaSamples.measuredAt,
      resetsAt: providerQuotaSamples.resetsAt,
    })
    .from(providerQuotaSamples)
    .where(
      and(
        eq(providerQuotaSamples.nodeId, nodeId),
        sql`(${providerQuotaSamples.id} = (
          select s2.id from provider_quota_samples s2
          where s2.node_id = ${nodeId} and s2.dimension = ${providerQuotaSamples.dimension}
          order by s2.measured_at desc limit 1
        ))`,
      ),
    );

  return rows.map((row) =>
    assessQuota(
      {
        dimension: row.dimension,
        limit: row.limit,
        used: row.used,
        reserved: row.reserved,
        source: row.source as QuotaSample["source"],
        measuredAt: row.measuredAt.toISOString(),
        resetsAt: row.resetsAt ? row.resetsAt.toISOString() : null,
      },
      now,
    ),
  );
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
