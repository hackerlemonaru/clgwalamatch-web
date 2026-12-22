import { writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { snapshotDbMetrics, withDbFeature } from "@/lib/db/metrics";
/**
 * Quota collector: reads usage from provider APIs where available and writes
 * provider_quota_samples rows.
 *
 * Phase 4 rules:
 * - Unknown usage stays unknown (used = null, source = "unknown"), never 0.
 * - Actual plan limits are encoded per provider:
 *   Ably Free (Nov 2026): 500 concurrent connections, 500 concurrent channels,
 *   500 MAU, 6M messages/month per app.
 *   Supabase Free: 2 projects/org, 500 MB DB, 5 GB egress, 200 realtime users.
 *   Neon Free: 100 projects, 10 branches, 100 CU-hours, 1 GB storage/project,
 *   5 GB egress, 5 min autosuspend.
 *
 * Usage:
 *   DATABASE_URL=postgres://... pnpm tsx scripts/chatmesh/collect-quota.ts
 */
import { loadChatmeshEnv } from "./env";

loadChatmeshEnv();

import { getDb, type Database } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { latestQuotaAssessments, recordQuotaSample } from "@/lib/chatmesh/registry";
import { combineAdmission, type QuotaSample } from "@/lib/chatmesh/quota/engine";

type SampleInput = Omit<QuotaSample, "measuredAt"> & { measuredAt?: string };

function monthEnd(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

async function fetchJson(
  url: string,
  headers: Record<string, string>,
): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json", ...headers },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

function unknownSample(
  dimension: string,
  limit: number,
  resetsAt: string | null,
  metricKind: QuotaSample["metricKind"] = "cumulative",
): SampleInput {
  return {
    dimension,
    limit,
    used: null,
    unknown: true,
    reserved: 0,
    source: "unknown",
    metricKind,
    resetsAt,
  };
}

/**
 * Conservative admission budget when the provider does not expose current
 * usage: locally tracked allocations are a known lower bound, plus an explicit
 * headroom fraction for usage this database cannot see (stale clients, other
 * tooling). The estimate is never zero and keeps the engine's reserve intact.
 */
function conservativeBudget(input: {
  dimension: string;
  limit: number;
  localUsed: number;
  headroomFraction: number;
  metricKind: SampleInput["metricKind"];
  resetsAt: string | null;
}): SampleInput {
  // Fractional limits (for example storage in GB) must keep fractional
  // headroom; only count-like limits are rounded up to at least one unit.
  const rawHeadroom = input.limit * input.headroomFraction;
  const headroom = input.limit > 10 ? Math.max(1, Math.ceil(rawHeadroom)) : rawHeadroom;
  return {
    dimension: input.dimension,
    limit: input.limit,
    used: Math.min(input.limit, input.localUsed + headroom),
    reserved: 0,
    source: "estimate",
    confidence: 0.5,
    metricKind: input.metricKind,
    resetsAt: input.resetsAt,
  };
}

type Row = Record<string, unknown>;
function rowsOf(value: unknown): Row[] {
  return (
    Array.isArray(value) ? value : ((value as { rows?: unknown[] })?.rows ?? [])
  ) as Row[];
}

/** Locally tracked connections, channels, monthly messages and MAU for one node. */
async function localUsage(
  db: Database,
  node: { id: string; kind: string; name: string },
): Promise<{
  connections: number;
  channels: number;
  messagesMonth: number;
  mauMonth: number;
}> {
  const sessionRows = rowsOf(
    await db.execute(sql`
      select
        (select count(*) from realtime_sessions
          where provider_node_id = ${node.id}::uuid and state = 'active' and expires_at > now())::int as active_connections,
        (select coalesce(sum(jsonb_array_length(channels)), 0) from realtime_sessions
          where provider_node_id = ${node.id}::uuid and state = 'active' and expires_at > now())::int as active_channels,
        (select count(distinct user_id) from realtime_sessions
          where provider_node_id = ${node.id}::uuid and connected_at >= date_trunc('month', now()))::int as mau_month
    `),
  );
  const reservationRows = rowsOf(
    await db.execute(sql`
      select
        coalesce(sum(amount) filter (where dimension = 'concurrent_connections'), 0)::int as conn_reserved,
        coalesce(sum(amount) filter (where dimension = 'concurrent_channels'), 0)::int as chan_reserved
      from budget_reservations
      where node_id = ${node.id}::uuid and released_at is null and expires_at > now()
    `),
  );
  const publisherPrefix =
    node.kind === "supabase"
      ? `supabase:${node.name.replace(/^supabase-/, "")}|%`
      : `${node.name}|%`;
  const deliveryRows = rowsOf(
    await db.execute(sql`
      select count(*)::int as n from outbox_deliveries
      where target like ${publisherPrefix}
        and status = 'delivered'
        and delivered_at >= date_trunc('month', now())
    `),
  );
  return {
    connections:
      Number(sessionRows[0]?.active_connections ?? 0) +
      Number(reservationRows[0]?.conn_reserved ?? 0),
    channels:
      Number(sessionRows[0]?.active_channels ?? 0) +
      Number(reservationRows[0]?.chan_reserved ?? 0),
    messagesMonth: Number(deliveryRows[0]?.n ?? 0),
    mauMonth: Number(sessionRows[0]?.mau_month ?? 0),
  };
}

async function collectAbly(
  db: Database,
  node: { id: string; name: string },
  config: Record<string, unknown>,
): Promise<{ samples: SampleInput[]; measured: boolean }> {
  const freeLimits = (config.freeLimits ?? {}) as Record<string, number>;
  const appId = typeof config.appId === "string" ? config.appId : "";
  const tokenEnv = typeof config.accessTokenEnv === "string" ? config.accessTokenEnv : "";
  const token = tokenEnv ? process.env[tokenEnv] : undefined;
  const limits = {
    messages: freeLimits.realtime_messages_month ?? 6_000_000,
    connections: freeLimits.concurrent_connections ?? 500,
    channels: freeLimits.concurrent_channels ?? 500,
    mau: freeLimits.monthly_active_users ?? 500,
  };
  const local = await localUsage(db, { ...node, kind: "ably" });
  // Concurrent channel/connection admission uses locally tracked allocations
  // plus explicit headroom. Ably's monthly stats expose only a historical
  // channels.peak (a synthetic probe burst this month reached 871/868), so that
  // peak must not block currently healthy providers forever.
  const concurrent: SampleInput[] = [
    conservativeBudget({
      dimension: "concurrent_connections",
      limit: limits.connections,
      localUsed: local.connections,
      headroomFraction: 0.05,
      metricKind: "current",
      resetsAt: null,
    }),
    conservativeBudget({
      dimension: "concurrent_channels",
      limit: limits.channels,
      localUsed: local.channels,
      headroomFraction: 0.05,
      metricKind: "current",
      resetsAt: null,
    }),
  ];

  if (token && appId) {
    const stats = (await fetchJson(
      `https://control.ably.net/v1/apps/${encodeURIComponent(appId)}/stats?unit=month&limit=1&direction=backwards`,
      { authorization: `Bearer ${token}` },
    )) as Array<{ entries?: Record<string, number> }> | null;
    const entries = stats?.[0]?.entries;
    if (entries) {
      const messages =
        entries["messages.all.all.billableCount"] ?? entries["messages.all.all.count"];
      const mau =
        entries["monthlyActiveUsers"] ??
        entries["monthly_active_users"] ??
        entries["mau.count"];
      const samples: SampleInput[] = [
        ...concurrent,
        typeof messages === "number"
          ? {
              dimension: "realtime_messages_month",
              limit: limits.messages,
              used: messages,
              reserved: 0,
              source: "dashboard",
              metricKind: "cumulative",
              resetsAt: monthEnd(),
            }
          : unknownSample("realtime_messages_month", limits.messages, monthEnd()),
        typeof mau === "number"
          ? {
              dimension: "monthly_active_users",
              limit: limits.mau,
              used: mau,
              reserved: 0,
              source: "dashboard",
              metricKind: "cumulative",
              resetsAt: monthEnd(),
            }
          : unknownSample("monthly_active_users", limits.mau, monthEnd()),
      ];
      return { samples, measured: true };
    }
  }
  // Monthly cumulative usage unavailable: keep it explicitly unknown.
  return {
    samples: [
      ...concurrent,
      unknownSample("realtime_messages_month", limits.messages, monthEnd()),
      unknownSample("monthly_active_users", limits.mau, monthEnd()),
    ],
    measured: false,
  };
}

async function collectSupabase(
  db: Database,
  node: { id: string; name: string },
  config: Record<string, unknown>,
): Promise<{ samples: SampleInput[]; measured: boolean }> {
  const freeLimits = (config.freeLimits ?? {}) as Record<string, number>;
  const projectRef =
    typeof config.projectRef === "string"
      ? config.projectRef
      : process.env.CHAT_SUPABASE_PROJECT_REF;
  const managementKeyEnv =
    typeof config.managementKeyEnv === "string"
      ? config.managementKeyEnv
      : "CHAT_SUPABASE_MANAGEMENT_KEY";
  const managementKey = process.env[managementKeyEnv];
  let maxConnections =
    freeLimits.concurrent_connections ?? freeLimits.realtime_peak_connections ?? 200;
  if (managementKey && projectRef) {
    const realtime = (await fetchJson(
      `https://api.supabase.com/v1/projects/${encodeURIComponent(projectRef)}/config/realtime`,
      { authorization: `Bearer ${managementKey}` },
    )) as { max_concurrent_users?: number; admin_suspended_at?: string | null } | null;
    if (realtime && typeof realtime.max_concurrent_users === "number") {
      maxConnections = realtime.max_concurrent_users;
    }
  }
  // Supabase Free does not expose usage counters (usage API 404). Use
  // conservative local-budget estimates: tracked allocations plus explicit
  // headroom, against the verified provider limits.
  const local = await localUsage(db, { ...node, kind: "supabase" });
  const samples: SampleInput[] = [
    conservativeBudget({
      dimension: "concurrent_connections",
      limit: maxConnections,
      localUsed: local.connections,
      headroomFraction: 0.05,
      metricKind: "current",
      resetsAt: null,
    }),
    conservativeBudget({
      dimension: "realtime_messages_month",
      limit: freeLimits.realtime_messages_month ?? 2_000_000,
      localUsed: local.messagesMonth,
      headroomFraction: 0.05,
      metricKind: "cumulative",
      resetsAt: monthEnd(),
    }),
    conservativeBudget({
      dimension: "database_storage_gb",
      limit: freeLimits.storage_gb ?? freeLimits.database_storage_gb ?? 0.5,
      localUsed: 0,
      headroomFraction: 0.1,
      metricKind: "current",
      resetsAt: null,
    }),
    conservativeBudget({
      dimension: "monthly_active_users",
      limit: freeLimits.monthly_active_users ?? 50_000,
      localUsed: local.mauMonth,
      headroomFraction: 0.05,
      metricKind: "cumulative",
      resetsAt: monthEnd(),
    }),
  ];
  return { samples, measured: false };
}

async function collectNeon(
  config: Record<string, unknown>,
): Promise<{ samples: SampleInput[]; measured: boolean }> {
  const freeLimits = (config.freeLimits ?? {}) as Record<string, number>;
  const projectId = typeof config.projectId === "string" ? config.projectId : "";
  const apiKeyEnv =
    typeof config.apiKeyEnv === "string" ? config.apiKeyEnv : "CHAT_NEON_API_KEY";
  const apiKey = process.env[apiKeyEnv];
  const orgId = typeof config.orgId === "string" ? config.orgId : "";
  const computeLimit = freeLimits.compute_hours_month ?? 100;
  const storageLimit = freeLimits.storage_gb ?? 1;
  if (!projectId) {
    // Account candidate without a project yet: limits only, usage unknown.
    return {
      samples: [
        unknownSample("compute_hours_month", computeLimit, monthEnd()),
        unknownSample("database_storage_gb", storageLimit, null, "current"),
      ],
      measured: false,
    };
  }
  if (apiKey) {
    // Consumption history needs org_id; the Free plan may return 404. When it
    // is unavailable, usage remains unknown (not zero).
    const query = orgId ? `org_id=${encodeURIComponent(orgId)}&` : "";
    const history = (await fetchJson(
      `https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}/consumption_history?${query}from=${encodeURIComponent(new Date(Date.now() - 30 * 86_400_000).toISOString())}&granularity=monthly`,
      { authorization: `Bearer ${apiKey}` },
    )) as {
      periods?: Array<{ consumption?: Array<{ metrics?: Record<string, number> }> }>;
    } | null;
    const metrics = history?.periods?.[0]?.consumption?.[0]?.metrics;
    if (metrics) {
      return {
        samples: [
          {
            dimension: "compute_hours_month",
            limit: computeLimit,
            used: Number(metrics.compute_time_seconds ?? 0) / 3600,
            reserved: 0,
            source: "dashboard",
            resetsAt: monthEnd(),
          },
          {
            dimension: "database_storage_gb",
            limit: storageLimit,
            used: Number(metrics.synthetic_storage_size_bytes ?? 0) / 1024 ** 3,
            reserved: 0,
            source: "dashboard",
            metricKind: "current",
            resetsAt: null,
          },
        ],
        measured: true,
      };
    }
  }
  return {
    samples: [
      unknownSample("compute_hours_month", computeLimit, monthEnd()),
      unknownSample("database_storage_gb", storageLimit, null, "current"),
    ],
    measured: false,
  };
}

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is required (override it explicitly for local staging)",
    );
  }
  const db = getDb();
  const nodes = await db.select().from(providerNodes);
  let total = 0;
  // Collect in parallel: sequential 12s fetch timeouts across many nodes can
  // exceed the 180s systemd start timeout and leave admission samples stale.
  const collected = await Promise.all(
    nodes.map(async (node) => {
      let result: { samples: SampleInput[]; measured: boolean } | null = null;
      try {
        if (node.kind === "ably") result = await collectAbly(db, node, node.config);
        else if (node.kind === "supabase")
          result = await collectSupabase(db, node, node.config);
        else if (node.kind === "neon") result = await collectNeon(node.config);
      } catch (error) {
        console.error(
          `${node.kind}/${node.name}: collector failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        result = null;
      }
      return { node, result };
    }),
  );
  for (const { node, result } of collected) {
    if (!result) continue;
    for (const sample of result.samples) {
      await recordQuotaSample(db, node.id, {
        ...sample,
        measuredAt: sample.measuredAt ?? new Date().toISOString(),
      });
      total += 1;
    }
    const assessments = await latestQuotaAssessments(db, node.id);
    console.log(
      `${node.kind}/${node.name}: ${result.samples.length} samples (source=${
        result.measured ? "measured" : "unknown/estimate"
      }) admission=${combineAdmission(assessments)}`,
    );
  }
  console.log(`recorded ${total} quota samples`);
}

withDbFeature("quota_collection", main)
  .then(() => {
    if (process.env.CHATMESH_METRICS_OUT) {
      writeFileSync(
        process.env.CHATMESH_METRICS_OUT,
        JSON.stringify(snapshotDbMetrics(), null, 2),
      );
    }
  })
  .catch((error) => {
    console.error(
      "collect-quota failed:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
