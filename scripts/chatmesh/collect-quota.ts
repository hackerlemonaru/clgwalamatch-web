import { writeFileSync } from "node:fs";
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

import { getDb } from "@/lib/db";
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

async function collectAbly(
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

  if (token && appId) {
    const stats = (await fetchJson(
      `https://control.ably.net/v1/apps/${encodeURIComponent(appId)}/stats?unit=month&limit=1`,
      { authorization: `Bearer ${token}` },
    )) as Array<{ entries?: Record<string, number> }> | null;
    const entries = stats?.[0]?.entries;
    if (entries) {
      const messages =
        entries["messages.all.all.billableCount"] ?? entries["messages.all.all.count"];
      const connections = entries["connections.all.peak"];
      const channels = entries["channels.peak"] ?? entries["channels.all.peak"];
      const mau = entries["monthlyActiveUsers"] ?? entries["monthly_active_users"];
      const samples: SampleInput[] = [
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
        typeof connections === "number"
          ? {
              dimension: "concurrent_connections",
              limit: limits.connections,
              used: connections,
              reserved: 0,
              source: "dashboard",
              metricKind: "peak",
              resetsAt: null,
            }
          : unknownSample("concurrent_connections", limits.connections, null, "peak"),
        typeof channels === "number"
          ? {
              dimension: "concurrent_channels",
              limit: limits.channels,
              used: channels,
              reserved: 0,
              source: "dashboard",
              metricKind: "peak",
              resetsAt: null,
            }
          : unknownSample("concurrent_channels", limits.channels, null, "peak"),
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
  // No stats available: record limits, but keep usage explicitly unknown.
  return {
    samples: [
      unknownSample("realtime_messages_month", limits.messages, monthEnd()),
      unknownSample("concurrent_connections", limits.connections, null, "peak"),
      unknownSample("concurrent_channels", limits.channels, null, "peak"),
      unknownSample("monthly_active_users", limits.mau, monthEnd()),
    ],
    measured: false,
  };
}

async function collectSupabase(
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
  let maxConnections = freeLimits.concurrent_connections ?? 200;
  if (managementKey && projectRef) {
    const realtime = (await fetchJson(
      `https://api.supabase.com/v1/projects/${encodeURIComponent(projectRef)}/config/realtime`,
      { authorization: `Bearer ${managementKey}` },
    )) as { max_concurrent_users?: number } | null;
    if (realtime && typeof realtime.max_concurrent_users === "number") {
      maxConnections = realtime.max_concurrent_users;
    }
  }
  // Supabase usage history / realtime counters are not exposed on Free:
  // usage stays explicitly unknown.
  const samples: SampleInput[] = [
    unknownSample("concurrent_connections", maxConnections, null, "peak"),
    unknownSample(
      "realtime_messages_month",
      freeLimits.realtime_messages_month ?? 2_000_000,
      monthEnd(),
    ),
    unknownSample("database_storage_gb", freeLimits.storage_gb ?? 0.5, null, "current"),
    unknownSample(
      "monthly_active_users",
      freeLimits.monthly_active_users ?? 50_000,
      monthEnd(),
    ),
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
  for (const node of nodes) {
    let result: { samples: SampleInput[]; measured: boolean } | null = null;
    if (node.kind === "ably") result = await collectAbly(node.config);
    else if (node.kind === "supabase") result = await collectSupabase(node.config);
    else if (node.kind === "neon") result = await collectNeon(node.config);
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
  process.exit(0);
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
