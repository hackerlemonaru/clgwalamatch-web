import { writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { snapshotDbMetrics, withDbFeature } from "@/lib/db/metrics";
/**
 * Quota collector: reads provider usage where available, reconciles it with
 * durable month-to-date counters, and writes provider_quota_samples rows.
 *
 * Accounting rules:
 * - Unknown usage stays unknown (used = null, source = "unknown"), never 0.
 * - Actual plan limits are encoded per provider:
 *   Ably Free (Nov 2026): 500 concurrent connections, 500 concurrent channels,
 *   500 MAU, 6M messages/month per app.
 *   Supabase Free: 2 projects/org, 500 MB DB, 5 GB egress, 200 realtime users.
 *   Neon Free: 100 projects, 10 branches, 100 CU-hours, 1 GB storage/project,
 *   5 GB egress, 5 min autosuspend.
 * - Monthly cumulative dimensions use durable provider_usage_counters (publish
 *   operations, deliveries, retries, rejections, connection allocations and
 *   distinct monthly users) accumulated at each real operation. They do not
 *   depend on seven-day disposable outbox rows.
 * - Where a provider returns measured usage, the collector records the
 *   conservative maximum of provider value and local durable counter, with
 *   reconciliation notes. Where it does not, the value is labelled "estimate"
 *   with an explicit confidence and headroom, never a fabricated zero.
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
import { readDurableMonthlyUsage } from "@/lib/chatmesh/quota/counters";
import { neonProjectUsageSamples } from "@/lib/chatmesh/quota/neon-usage";
import { releaseExpiredReservations } from "@/lib/chatmesh/realtime/allocation";
import { expireStaleRealtimeSessions } from "@/lib/chatmesh/realtime/session";

type SampleInput = Omit<QuotaSample, "measuredAt"> & { measuredAt?: string };

const NEON_STORAGE_ESTIMATE_GB = Math.max(
  0.05,
  Number(process.env.CHAT_NEON_STORAGE_ESTIMATE_GB ?? 0.25) || 0.25,
);

function monthEnd(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

type FetchResult = { data: unknown | null; status: number | null; error: string | null };

async function fetchJson(
  url: string,
  headers: Record<string, string>,
): Promise<FetchResult> {
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json", ...headers },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      return { data: null, status: res.status, error: `http_${res.status}` };
    }
    return { data: (await res.json()) as unknown, status: res.status, error: null };
  } catch (error) {
    return {
      data: null,
      status: null,
      error: error instanceof Error ? error.message.slice(0, 80) : "fetch_failed",
    };
  }
}

function unknownSample(
  dimension: string,
  limit: number,
  resetsAt: string | null,
  metricKind: QuotaSample["metricKind"] = "cumulative",
  notes?: string,
): SampleInput {
  return {
    dimension,
    limit,
    used: null,
    unknown: true,
    reserved: 0,
    source: "unknown",
    confidence: 0,
    metricKind,
    resetsAt,
    notes: notes ?? null,
  };
}

/**
 * Conservative admission budget when current usage cannot be measured
 * directly: durable locally observed usage plus explicit headroom for usage
 * this database cannot see (stale clients, other tooling). The estimate is
 * labelled estimate with a confidence; it is never presented as measured.
 */
function conservativeBudget(input: {
  dimension: string;
  limit: number;
  localUsed: number;
  headroomFraction: number;
  metricKind: SampleInput["metricKind"];
  resetsAt: string | null;
  confidence?: number;
  notes?: string;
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
    confidence: input.confidence ?? 0.55,
    metricKind: input.metricKind,
    resetsAt: input.resetsAt,
    notes: input.notes ?? null,
  };
}

type Row = Record<string, unknown>;
function rowsOf(value: unknown): Row[] {
  return (
    Array.isArray(value) ? value : ((value as { rows?: unknown[] })?.rows ?? [])
  ) as Row[];
}

/** Locally tracked live connections, channels and session users for one node. */
async function localCurrentUsage(
  db: Database,
  node: { id: string },
): Promise<{
  connections: number;
  channels: number;
  sessionMauMonth: number;
}> {
  const sessionRows = rowsOf(
    await db.execute(sql`
      select
        (select count(*) from realtime_sessions
          where provider_node_id = ${node.id}::uuid and state = 'active' and expires_at > now())::int as active_connections,
        (select coalesce(sum(jsonb_array_length(channels)), 0) from realtime_sessions
          where provider_node_id = ${node.id}::uuid and state = 'active' and expires_at > now())::int as active_channels,
        (select count(distinct user_id) from realtime_sessions
          where provider_node_id = ${node.id}::uuid and connected_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc')::int as mau_month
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
  return {
    connections:
      Number(sessionRows[0]?.active_connections ?? 0) +
      Number(reservationRows[0]?.conn_reserved ?? 0),
    channels:
      Number(sessionRows[0]?.active_channels ?? 0) +
      Number(reservationRows[0]?.chan_reserved ?? 0),
    sessionMauMonth: Number(sessionRows[0]?.mau_month ?? 0),
  };
}

/** Durable month-to-date counters for one node (survives outbox expiry). */
async function durableUsage(db: Database, node: { id: string }) {
  return readDurableMonthlyUsage(
    db as unknown as Parameters<typeof readDurableMonthlyUsage>[0],
    node.id,
  );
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
    mau: freeLimits.monthly_active_users ?? freeLimits.mau_month ?? 500,
  };
  const [local, durable] = await Promise.all([
    localCurrentUsage(db, node),
    durableUsage(db, node),
  ]);
  const localMau = Math.max(durable.mauMonth, local.sessionMauMonth);
  // Actual publish and delivery operations plus retries and rejections are
  // durable month-to-date counters, independent of outbox hint retention.
  const localMessages = durable.publishOperations + durable.deliveryOperations;
  const durableNotes =
    `durable_period=${durable.periodStart};publish=${durable.publishOperations};` +
    `deliveries=${durable.deliveryOperations};retries=${durable.publishRetries};` +
    `failures=${durable.publishFailures};rejections=${durable.providerRejections};` +
    `allocations=${durable.connectionAllocations};mau=${durable.mauMonth}`;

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
      confidence: 0.55,
      notes: `live_allocations=${local.connections};${durableNotes}`,
    }),
    conservativeBudget({
      dimension: "concurrent_channels",
      limit: limits.channels,
      localUsed: local.channels,
      headroomFraction: 0.05,
      metricKind: "current",
      resetsAt: null,
      confidence: 0.5,
      notes: `live_channels=${local.channels};historical_peak_not_used;${durableNotes}`,
    }),
  ];

  if (token && appId) {
    const statsResponse = await fetchJson(
      `https://control.ably.net/v1/apps/${encodeURIComponent(appId)}/stats?unit=month&limit=1&direction=backwards`,
      { authorization: `Bearer ${token}` },
    );
    const stats = statsResponse.data as Array<{
      entries?: Record<string, number>;
    }> | null;
    const entries = stats?.[0]?.entries;
    if (entries) {
      const messages =
        entries["messages.all.all.billableCount"] ?? entries["messages.all.all.count"];
      const mau =
        entries["monthlyActiveUsers"] ??
        entries["monthly_active_users"] ??
        entries["mau.count"];
      const providerMessages = typeof messages === "number" ? messages : null;
      const providerMau = typeof mau === "number" ? mau : null;
      const reconciledMessages =
        providerMessages === null ? null : Math.max(providerMessages, localMessages);
      const reconciledMau = providerMau === null ? null : Math.max(providerMau, localMau);
      const samples: SampleInput[] = [
        ...concurrent,
        reconciledMessages !== null
          ? {
              dimension: "realtime_messages_month",
              limit: limits.messages,
              used: Math.min(limits.messages, reconciledMessages),
              reserved: 0,
              source: "dashboard",
              confidence: 0.9,
              metricKind: "cumulative",
              resetsAt: monthEnd(),
              notes: `provider_http=${statsResponse.status};provider_messages=${providerMessages};conservative_max=true;${durableNotes}`,
            }
          : conservativeBudget({
              dimension: "realtime_messages_month",
              limit: limits.messages,
              localUsed: localMessages,
              headroomFraction: 0.05,
              metricKind: "cumulative",
              resetsAt: monthEnd(),
              confidence: 0.55,
              notes: `provider_http=${statsResponse.status};monthly_messages_unavailable;${durableNotes}`,
            }),
        reconciledMau !== null
          ? {
              dimension: "monthly_active_users",
              limit: limits.mau,
              used: Math.min(limits.mau, reconciledMau),
              reserved: 0,
              source: "dashboard",
              confidence: 0.9,
              metricKind: "cumulative",
              resetsAt: monthEnd(),
              notes: `provider_http=${statsResponse.status};provider_mau=${providerMau};local_mau=${localMau};conservative_max=true`,
            }
          : conservativeBudget({
              dimension: "monthly_active_users",
              limit: limits.mau,
              localUsed: localMau,
              headroomFraction: 0.05,
              metricKind: "cumulative",
              resetsAt: monthEnd(),
              confidence: 0.5,
              notes: `provider_http=${statsResponse.status};monthly_mau_unavailable;local_mau=${localMau}`,
            }),
      ];
      return { samples, measured: true };
    }
    // Stats request failed or returned no entries: fall back to durable
    // counters plus explicit headroom, never zero and never stale peaks.
    return {
      samples: [
        ...concurrent,
        conservativeBudget({
          dimension: "realtime_messages_month",
          limit: limits.messages,
          localUsed: localMessages,
          headroomFraction: 0.05,
          metricKind: "cumulative",
          resetsAt: monthEnd(),
          confidence: 0.55,
          notes: `provider_stats_error=${statsResponse.error ?? "no_entries"};provider_http=${statsResponse.status};${durableNotes}`,
        }),
        conservativeBudget({
          dimension: "monthly_active_users",
          limit: limits.mau,
          localUsed: localMau,
          headroomFraction: 0.05,
          metricKind: "cumulative",
          resetsAt: monthEnd(),
          confidence: 0.5,
          notes: `provider_stats_error=${statsResponse.error ?? "no_entries"};provider_http=${statsResponse.status};local_mau=${localMau}`,
        }),
      ],
      measured: false,
    };
  }
  return {
    samples: [
      ...concurrent,
      conservativeBudget({
        dimension: "realtime_messages_month",
        limit: limits.messages,
        localUsed: localMessages,
        headroomFraction: 0.05,
        metricKind: "cumulative",
        resetsAt: monthEnd(),
        confidence: 0.55,
        notes: `provider_credentials_missing_or_stats_disabled;${durableNotes}`,
      }),
      conservativeBudget({
        dimension: "monthly_active_users",
        limit: limits.mau,
        localUsed: localMau,
        headroomFraction: 0.05,
        metricKind: "cumulative",
        resetsAt: monthEnd(),
        confidence: 0.5,
        notes: `provider_credentials_missing_or_stats_disabled;local_mau=${localMau}`,
      }),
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
  let configResponseStatus: number | null = null;
  if (managementKey && projectRef) {
    const realtimeResponse = await fetchJson(
      `https://api.supabase.com/v1/projects/${encodeURIComponent(projectRef)}/config/realtime`,
      { authorization: `Bearer ${managementKey}` },
    );
    configResponseStatus = realtimeResponse.status;
    const realtime = realtimeResponse.data as {
      max_concurrent_users?: number;
      admin_suspended_at?: string | null;
    } | null;
    if (realtime && typeof realtime.max_concurrent_users === "number") {
      maxConnections = realtime.max_concurrent_users;
    }
  }
  const [local, durable] = await Promise.all([
    localCurrentUsage(db, node),
    durableUsage(db, node),
  ]);
  const localMau = Math.max(durable.mauMonth, local.sessionMauMonth);
  const localMessages = durable.publishOperations + durable.deliveryOperations;
  const durableNotes =
    `durable_period=${durable.periodStart};publish=${durable.publishOperations};` +
    `deliveries=${durable.deliveryOperations};retries=${durable.publishRetries};` +
    `failures=${durable.publishFailures};rejections=${durable.providerRejections};` +
    `allocations=${durable.connectionAllocations};mau=${durable.mauMonth}`;
  // Supabase Free does not expose usage counters (usage API 404). Use durable
  // local counters plus explicit headroom against verified provider limits.
  // The storage row is an explicit low-confidence planning estimate, not a
  // measurement: ChatMesh stores no tables there and the provider usage API
  // is unavailable.
  const samples: SampleInput[] = [
    conservativeBudget({
      dimension: "concurrent_connections",
      limit: maxConnections,
      localUsed: local.connections,
      headroomFraction: 0.05,
      metricKind: "current",
      resetsAt: null,
      confidence: 0.55,
      notes: `live_allocations=${local.connections};provider_config_http=${configResponseStatus ?? "none"};${durableNotes}`,
    }),
    conservativeBudget({
      dimension: "concurrent_channels",
      limit: freeLimits.concurrent_channels ?? maxConnections,
      localUsed: local.channels,
      headroomFraction: 0.05,
      metricKind: "current",
      resetsAt: null,
      confidence: 0.55,
      notes: `live_allocations=${local.channels};provider_config_http=${configResponseStatus ?? "none"};${durableNotes}`,
    }),
    conservativeBudget({
      dimension: "realtime_messages_month",
      limit: freeLimits.realtime_messages_month ?? 2_000_000,
      localUsed: localMessages,
      headroomFraction: 0.05,
      metricKind: "cumulative",
      resetsAt: monthEnd(),
      confidence: 0.6,
      notes: `provider_usage_api_unavailable;durable_counters_only;${durableNotes}`,
    }),
    {
      dimension: "database_storage_gb",
      limit: freeLimits.storage_gb ?? freeLimits.database_storage_gb ?? 0.5,
      used: (freeLimits.storage_gb ?? freeLimits.database_storage_gb ?? 0.5) * 0.1,
      reserved: 0,
      source: "estimate",
      confidence: 0.25,
      metricKind: "estimated",
      resetsAt: null,
      notes:
        "not_measured: provider usage API unavailable; ChatMesh stores no tables on this project; low-confidence planning estimate only, verify in provider dashboard",
    },
    conservativeBudget({
      dimension: "monthly_active_users",
      limit: freeLimits.monthly_active_users ?? 50_000,
      localUsed: localMau,
      headroomFraction: 0.05,
      metricKind: "cumulative",
      resetsAt: monthEnd(),
      confidence: 0.5,
      notes: `provider_usage_api_unavailable;durable_distinct_users=${durable.mauMonth};session_mau=${local.sessionMauMonth}`,
    }),
  ];
  return { samples, measured: false };
}

async function collectGateway(
  db: Database,
  node: { id: string; name: string },
  config: Record<string, unknown>,
): Promise<{ samples: SampleInput[]; measured: boolean }> {
  const freeLimits = (config.freeLimits ?? {}) as Record<string, number>;
  const limit = Math.max(
    1,
    Number(config.maxConnections ?? freeLimits.concurrent_connections ?? 750) || 750,
  );
  const [local, durable] = await Promise.all([
    localCurrentUsage(db, node),
    durableUsage(db, node),
  ]);
  const durableNotes =
    `durable_period=${durable.periodStart};publish=${durable.publishOperations};` +
    `deliveries=${durable.deliveryOperations};retries=${durable.publishRetries};` +
    `failures=${durable.publishFailures};rejections=${durable.providerRejections};` +
    `allocations=${durable.connectionAllocations};mau=${durable.mauMonth}`;
  // Self-hosted WebSocket gateway: admission uses locally tracked allocations
  // plus explicit headroom; no provider usage API exists for this node.
  return {
    samples: [
      conservativeBudget({
        dimension: "concurrent_connections",
        limit,
        localUsed: local.connections,
        headroomFraction: 0.05,
        metricKind: "current",
        resetsAt: null,
        confidence: 0.5,
        notes: `live_allocations=${local.connections};self_hosted_gateway;${durableNotes}`,
      }),
      conservativeBudget({
        dimension: "concurrent_channels",
        limit,
        localUsed: local.channels,
        headroomFraction: 0.05,
        metricKind: "current",
        resetsAt: null,
        confidence: 0.5,
        notes: `live_allocations=${local.channels};self_hosted_gateway;${durableNotes}`,
      }),
    ],
    measured: false,
  };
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
        unknownSample(
          "compute_hours_month",
          computeLimit,
          monthEnd(),
          "cumulative",
          "no_project_configured",
        ),
        unknownSample(
          "database_storage_gb",
          storageLimit,
          null,
          "current",
          "no_project_configured",
        ),
      ],
      measured: false,
    };
  }
  if (apiKey) {
    // Free-plan project metrics are available even though consumption_history
    // is paid-only. Prefer provider project-detail metrics and label any
    // missing storage metric as a conservative estimate, never verified zero.
    const projectResponse = await fetchJson(
      `https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}`,
      { authorization: `Bearer ${apiKey}` },
    );
    const projectDetail =
      ((projectResponse.data as { project?: Record<string, unknown> } | null)?.project as
        Record<string, unknown> | undefined) ?? null;
    if (projectDetail) {
      const fromProject = neonProjectUsageSamples({
        project: projectDetail,
        computeLimit,
        storageLimit,
        fallbackResetsAt: monthEnd(),
        storageEstimateGb: NEON_STORAGE_ESTIMATE_GB,
      });
      if (fromProject) return fromProject;
    }
    // Consumption history needs org_id; the Free plan may return 404. When it
    // is unavailable, usage remains unknown (not zero).
    const query = orgId ? `org_id=${encodeURIComponent(orgId)}&` : "";
    const historyResponse = await fetchJson(
      `https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}/consumption_history?${query}from=${encodeURIComponent(new Date(Date.now() - 30 * 86_400_000).toISOString())}&granularity=monthly`,
      { authorization: `Bearer ${apiKey}` },
    );
    const history = historyResponse.data as {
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
            confidence: 0.9,
            resetsAt: monthEnd(),
            notes: `provider_http=${historyResponse.status};compute_time_seconds=${metrics.compute_time_seconds ?? 0}`,
          },
          {
            dimension: "database_storage_gb",
            limit: storageLimit,
            used: Number(metrics.synthetic_storage_size_bytes ?? 0) / 1024 ** 3,
            reserved: 0,
            source: "dashboard",
            confidence: 0.9,
            metricKind: "current",
            resetsAt: null,
            notes: `provider_http=${historyResponse.status};synthetic_storage_size_bytes=${metrics.synthetic_storage_size_bytes ?? 0}`,
          },
        ],
        measured: true,
      };
    }
    return {
      samples: [
        unknownSample(
          "compute_hours_month",
          computeLimit,
          monthEnd(),
          "cumulative",
          `provider_http=${historyResponse.status ?? "none"};error=${historyResponse.error ?? "no_metrics"};project_detail_http=${projectResponse.status ?? "none"};project_detail_error=${projectResponse.error ?? "no_metrics"}`,
        ),
        unknownSample(
          "database_storage_gb",
          storageLimit,
          null,
          "current",
          `provider_http=${historyResponse.status ?? "none"};error=${historyResponse.error ?? "no_metrics"};project_detail_http=${projectResponse.status ?? "none"};project_detail_error=${projectResponse.error ?? "no_metrics"}`,
        ),
      ],
      measured: false,
    };
  }
  return {
    samples: [
      unknownSample(
        "compute_hours_month",
        computeLimit,
        monthEnd(),
        "cumulative",
        "provider_api_key_missing",
      ),
      unknownSample(
        "database_storage_gb",
        storageLimit,
        null,
        "current",
        "provider_api_key_missing",
      ),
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
  // Expired quota reservations and stale realtime leases must not stay active.
  // Active-budget queries already ignore expired rows; this also bounds the
  // ledger by marking them released/expired on every scheduled collector run.
  const releasedReservations = await releaseExpiredReservations(db);
  const expiredSessions = await expireStaleRealtimeSessions(db);
  console.log(
    `maintenance: released_expired_reservations=${releasedReservations} expired_stale_sessions=${expiredSessions}`,
  );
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
        else if (node.kind === "laptop-gateway")
          result = await collectGateway(db, node, node.config);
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
        result.measured ? "measured/reconciled" : "estimate/unknown"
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
    // Exit explicitly: the HTTP/DB pools keep idle sockets for four minutes,
    // which exceeds the oneshot service start timeout even after all samples
    // are recorded.
    process.exit(0);
  })
  .catch((error) => {
    console.error(
      "collect-quota failed:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
