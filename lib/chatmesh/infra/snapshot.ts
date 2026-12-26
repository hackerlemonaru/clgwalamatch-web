import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { poolSettings } from "@/lib/db/pool-config";
import {
  assessQuota,
  combineAdmission,
  type AdmissionLevel,
  type NodeState,
  type QuotaAssessment,
  type QuotaSource,
} from "@/lib/chatmesh/quota/engine";
import { capacityPlan, type CapacityScenario } from "./capacity";

export type SanitizedTelemetry = {
  capturedAt: string | null;
  state: string | null;
  observedState: string | null;
  recommendationReason: string | null;
  nova: Record<string, unknown> | null;
  system: Record<string, unknown> | null;
  hardware: Record<string, unknown> | null;
  network: Record<string, unknown> | null;
  gateway: Record<string, unknown> | null;
  workloads: { name: string; status: string; detail?: string }[];
  agentVersion: string | null;
};

export type NodeQuotaView = QuotaAssessment & {
  source: QuotaSource;
  measuredAt: string;
  resetsAt: string | null;
  limit: number;
  used: number;
  reserved: number;
};

export type InfrastructureNode = {
  id: string;
  kind: string;
  name: string;
  roles: string[];
  state: NodeState;
  ownerApproved: boolean;
  priority: number;
  region: string | null;
  quotaScope: string;
  endpointHost: string | null;
  version: number;
  lastHealthyAt: string | null;
  admission: AdmissionLevel;
  quota: NodeQuotaView[];
  replacementEligible: boolean;
  workloads: string[];
  telemetry: SanitizedTelemetry | null;
  telemetryAgeSeconds: number | null;
};

export type BackupSummary = {
  kind: string;
  status: string;
  finishedAt: string | null;
  ageSeconds: number | null;
  sizeBytes: number | null;
  error: string | null;
};

export type InfrastructureSnapshot = {
  generatedAt: string;
  database: {
    reachable: boolean;
    latencyMs: number | null;
    error: string | null;
    pool: {
      max: number;
      idleSeconds: number;
      lifetimeSeconds: number;
      connectTimeoutSeconds: number;
      statementTimeoutMs: number;
      idleTxTimeoutMs: number;
    };
  };
  outbox: {
    pending: number;
    retrying: number;
    oldestPendingAt: string | null;
    oldestAgeSeconds: number | null;
    published24h: number;
  };
  backups: {
    latest: BackupSummary[];
    checkpointAgeSeconds: number | null;
    dailyAgeSeconds: number | null;
    restoreTestAgeSeconds: number | null;
    checkpointStale: boolean;
    dailyStale: boolean;
  };
  nodes: InfrastructureNode[];
  nova: (SanitizedTelemetry & { online: boolean; ageSeconds: number | null }) | null;
  capacity: CapacityScenario[];
};

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}
function rec(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}
function ageSeconds(value: unknown, now: Date): number | null {
  const isoValue = iso(value);
  if (!isoValue) return null;
  const ms = Date.parse(isoValue);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round((now.getTime() - ms) / 1000));
}
function endpointHost(endpoint: string | null): string | null {
  if (!endpoint) return null;
  try {
    return new URL(endpoint).host;
  } catch {
    return null;
  }
}

/** Whitelisted, sanitized view of a stored telemetry payload. */
export function sanitizeTelemetryPayload(
  payload: unknown,
  meta: { capturedAt?: Date | string | null; state?: string | null },
): SanitizedTelemetry {
  const root = rec(payload) ?? {};
  const nova = rec(root.nova);
  const system = rec(root.system);
  const hardware = rec(root.hardware);
  const network = rec(root.network);
  const gateway = rec(root.gateway);
  const recommendation = rec(root.recommendation);
  const workloads = Array.isArray(root.workloads)
    ? root.workloads
        .map((item) => {
          const row = rec(item);
          if (!row || typeof row.name !== "string") return null;
          return {
            name: row.name.slice(0, 48),
            status: typeof row.status === "string" ? row.status : "inactive",
            ...(typeof row.detail === "string"
              ? { detail: row.detail.slice(0, 160) }
              : {}),
          };
        })
        .filter(
          (item): item is { name: string; status: string; detail?: string } =>
            item !== null,
        )
    : [];
  return {
    capturedAt: iso(meta.capturedAt ?? root.capturedAt),
    state: meta.state ?? null,
    observedState: str(recommendation?.state),
    recommendationReason: str(recommendation?.reason),
    nova: nova
      ? {
          mode: str(nova.mode),
          availableMiB: num(nova.availableMiB),
          totalMiB: num(nova.totalMiB),
          swapUsedMiB: num(nova.swapUsedMiB),
          memoryPsi: num(nova.memoryPsi),
          ioPsi: num(nova.ioPsi),
          cpuPsi: num(nova.cpuPsi),
          deferOptionalJobs: bool(nova.deferOptionalJobs),
          reduceNewWorkloads: bool(nova.reduceNewWorkloads),
          statusAgeSeconds: num(nova.statusAgeSeconds),
        }
      : null,
    system: system
      ? {
          load1: num(system.load1),
          load5: num(system.load5),
          load15: num(system.load15),
          cpuCount: num(system.cpuCount),
          cpuTempC: num(system.cpuTempC),
          ramTotalMiB: num(system.ramTotalMiB),
          ramAvailableMiB: num(system.ramAvailableMiB),
          diskTotalGiB: num(system.diskTotalGiB),
          diskUsedGiB: num(system.diskUsedGiB),
          diskFreeGiB: num(system.diskFreeGiB),
          uptimeSeconds: num(system.uptimeSeconds),
        }
      : null,
    hardware: hardware
      ? {
          smartHealth: str(hardware.smartHealth),
          temperatureC: num(hardware.temperatureC),
          reallocatedSectors: num(hardware.reallocatedSectors),
          pendingSectors: num(hardware.pendingSectors),
          crcErrors: num(hardware.crcErrors),
        }
      : null,
    network: network
      ? {
          online: bool(network.online),
          latencyMs: num(network.latencyMs),
          gatewayReachable: bool(network.gatewayReachable),
          dnsOk: bool(network.dnsOk),
        }
      : null,
    gateway: gateway
      ? {
          connections: num(gateway.connections),
          rssMiB: num(gateway.rssMiB),
          uptimeSeconds: num(gateway.uptimeSeconds),
          publishCount: num(gateway.publishCount),
          memoryMaxMiB: num(gateway.memoryMaxMiB),
          cpuUsageNs: num(gateway.cpuUsageNs),
        }
      : null,
    workloads,
    agentVersion: str(root.agentVersion),
  };
}

function roleWorkloads(node: { roles: string[]; state: string }): string[] {
  if (node.state !== "healthy" && node.state !== "warning") return [];
  const out: string[] = [];
  if (node.roles.includes("realtime")) out.push("realtime fan-out");
  if (node.roles.includes("gateway")) out.push("websocket gateway");
  if (node.roles.includes("backup")) out.push("encrypted backups");
  if (node.roles.includes("controller")) out.push("controller snapshot");
  if (node.roles.includes("chat-store") || node.roles.includes("core")) {
    out.push("database placement candidate");
  }
  if (node.roles.includes("media")) out.push("media storage");
  return out;
}

/**
 * Builds the authenticated infrastructure dashboard snapshot. Every field is
 * computed server-side; provider config/secret references are never included.
 */
export async function getInfrastructureSnapshot(
  now: Date = new Date(),
): Promise<InfrastructureSnapshot> {
  const db = getDb();

  let dbReachable = true;
  let dbLatencyMs: number | null = null;
  let dbError: string | null = null;
  const t0 = performance.now();
  try {
    await db.execute(sql`select 1`);
    dbLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
  } catch (error) {
    dbReachable = false;
    dbError = error instanceof Error ? error.message.slice(0, 160) : "database_error";
  }

  const [nodeRows, quotaRows, telemetryRows, outboxRows, backupRows] = await Promise.all([
    db.execute(sql`
      select id, kind, name, roles, state, owner_approved, priority, region,
             quota_scope, endpoint, version, last_healthy_at
      from provider_nodes order by priority desc, name
    `),
    db.execute(sql`
      select distinct on (node_id, dimension)
        node_id, dimension, limit_value, used_value, reserved_value,
        source, measured_at, resets_at
      from provider_quota_samples
      order by node_id, dimension, measured_at desc
    `),
    db.execute(sql`
      select distinct on (node_id) node_id, captured_at, reported_at, state, payload
      from node_telemetry
      order by node_id, captured_at desc
    `),
    db.execute(sql`
      select
        count(*) filter (where status = 'pending')::int as pending,
        count(*) filter (where status = 'pending' and attempts > 0)::int as retrying,
        min(created_at) filter (where status = 'pending') as oldest_pending_at,
        count(*) filter (where status = 'published' and published_at > now() - interval '24 hours')::int as published_24h
      from outbox_events
    `),
    db.execute(sql`
      select distinct on (kind) kind, status, finished_at, size_bytes, error
      from backup_runs order by kind, started_at desc
    `),
  ]);

  type RawNode = {
    id: string;
    kind: string;
    name: string;
    roles: string[] | null;
    state: string;
    owner_approved: boolean;
    priority: number;
    region: string | null;
    quota_scope: string;
    endpoint: string | null;
    version: number;
    last_healthy_at: Date | string | null;
  };
  type RawQuota = {
    node_id: string;
    dimension: string;
    limit_value: number;
    used_value: number;
    reserved_value: number;
    source: string;
    measured_at: Date | string;
    resets_at: Date | string | null;
  };
  type RawTelemetry = {
    node_id: string;
    captured_at: Date | string;
    state: string;
    payload: unknown;
  };

  const quotasByNode = new Map<string, NodeQuotaView[]>();
  for (const row of quotaRows as unknown as RawQuota[]) {
    const sample = {
      dimension: row.dimension,
      limit: Number(row.limit_value),
      used: Number(row.used_value),
      reserved: Number(row.reserved_value),
      source: row.source as QuotaSource,
      measuredAt: iso(row.measured_at)!,
      resetsAt: row.resets_at ? iso(row.resets_at) : null,
    };
    const assessment = assessQuota(sample, now);
    const view: NodeQuotaView = {
      ...assessment,
      source: sample.source,
      measuredAt: sample.measuredAt,
      resetsAt: sample.resetsAt,
      limit: sample.limit,
      used: sample.used,
      reserved: sample.reserved,
    };
    const list = quotasByNode.get(row.node_id) ?? [];
    list.push(view);
    quotasByNode.set(row.node_id, list);
  }

  const telemetryByNode = new Map<
    string,
    { row: RawTelemetry; view: SanitizedTelemetry }
  >();
  for (const row of telemetryRows as unknown as RawTelemetry[]) {
    telemetryByNode.set(row.node_id, {
      row,
      view: sanitizeTelemetryPayload(row.payload, {
        capturedAt: row.captured_at,
        state: row.state,
      }),
    });
  }

  const nodes: InfrastructureNode[] = (nodeRows as unknown as RawNode[]).map((row) => {
    const quota = quotasByNode.get(row.id) ?? [];
    const admission = combineAdmission(quota);
    const telemetry = telemetryByNode.get(row.id)?.view ?? null;
    const telemetryAge = telemetry ? ageSeconds(telemetry.capturedAt, now) : null;
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      roles: row.roles ?? [],
      state: row.state as NodeState,
      ownerApproved: row.owner_approved,
      priority: row.priority,
      region: row.region,
      quotaScope: row.quota_scope,
      endpointHost: endpointHost(row.endpoint),
      version: row.version,
      lastHealthyAt: row.last_healthy_at ? iso(row.last_healthy_at) : null,
      admission,
      quota,
      replacementEligible:
        row.owner_approved &&
        (row.state === "healthy" || row.state === "warning") &&
        (admission === "allow" || admission === "warn"),
      workloads: telemetry?.workloads.length
        ? telemetry.workloads.map((item) => `${item.name}:${item.status}`)
        : roleWorkloads({ roles: row.roles ?? [], state: row.state }),
      telemetry,
      telemetryAgeSeconds: telemetryAge,
    };
  });

  const outboxRaw = ((outboxRows as unknown as Record<string, unknown>[])[0] ??
    {}) as Record<string, unknown>;
  const oldestPendingAt = iso(outboxRaw.oldest_pending_at);
  const outbox = {
    pending: Number(outboxRaw.pending ?? 0),
    retrying: Number(outboxRaw.retrying ?? 0),
    oldestPendingAt,
    oldestAgeSeconds: ageSeconds(oldestPendingAt, now),
    published24h: Number(outboxRaw.published_24h ?? 0),
  };

  const latestBackups: BackupSummary[] = (
    backupRows as unknown as {
      kind: string;
      status: string;
      finished_at: Date | string | null;
      size_bytes: number | string | null;
      error: string | null;
    }[]
  ).map((row) => ({
    kind: row.kind,
    status: row.status,
    finishedAt: row.finished_at ? iso(row.finished_at) : null,
    ageSeconds: ageSeconds(row.finished_at, now),
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    error: row.error,
  }));
  const byKind = (kind: string) =>
    latestBackups.find((item) => item.kind === kind) ?? null;
  const checkpoint = byKind("checkpoint");
  const daily = byKind("daily");
  const restore = byKind("restore_test");
  const backups = {
    latest: latestBackups,
    checkpointAgeSeconds: checkpoint?.ageSeconds ?? null,
    dailyAgeSeconds: daily?.ageSeconds ?? null,
    restoreTestAgeSeconds: restore?.ageSeconds ?? null,
    // Checkpoints are every 15 min; allow 30 min before flagging staleness.
    checkpointStale: !checkpoint || (checkpoint.ageSeconds ?? Infinity) > 30 * 60,
    dailyStale: !daily || (daily.ageSeconds ?? Infinity) > 26 * 3600,
  };

  const laptop = nodes.find((node) => node.kind === "laptop-gateway") ?? null;
  const laptopTelemetry = laptop?.telemetry ?? null;
  const laptopAge = laptop?.telemetryAgeSeconds ?? null;
  const nova =
    laptopTelemetry !== null
      ? {
          ...laptopTelemetry,
          online: laptopAge !== null && laptopAge <= 180 && laptop?.state !== "retired",
          ageSeconds: laptopAge,
        }
      : null;

  const pool = poolSettings();

  return {
    generatedAt: now.toISOString(),
    database: {
      reachable: dbReachable,
      latencyMs: dbLatencyMs,
      error: dbError,
      pool: {
        max: pool.max,
        idleSeconds: pool.idleTimeoutSeconds,
        lifetimeSeconds: pool.maxLifetimeSeconds,
        connectTimeoutSeconds: pool.connectTimeoutSeconds,
        statementTimeoutMs: pool.statementTimeoutMs,
        idleTxTimeoutMs: pool.idleInTransactionTimeoutMs,
      },
    },
    outbox,
    backups,
    nodes,
    nova,
    capacity: capacityPlan(),
  };
}
