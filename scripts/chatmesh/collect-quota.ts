/**
 * Quota collector: reads usage from provider APIs where available and writes
 * provider_quota_samples rows. Values that cannot be measured cheaply are
 * recorded with source "estimate" (the engine treats estimates pessimistically).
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

async function collectAbly(
  config: Record<string, unknown>,
): Promise<{ samples: SampleInput[]; measured: boolean }> {
  const freeLimits = (config.freeLimits ?? {}) as Record<string, number>;
  const appId = typeof config.appId === "string" ? config.appId : "";
  const tokenEnv = typeof config.accessTokenEnv === "string" ? config.accessTokenEnv : "";
  const token = tokenEnv ? process.env[tokenEnv] : undefined;
  const base: SampleInput[] = [];

  if (token && appId) {
    const stats = (await fetchJson(
      `https://control.ably.net/v1/apps/${encodeURIComponent(appId)}/stats?unit=month&limit=1`,
      { authorization: `Bearer ${token}` },
    )) as Array<{ entries?: Record<string, number> }> | null;
    const entries = stats?.[0]?.entries;
    if (entries) {
      const messages =
        entries["messages.all.all.billableCount"] ??
        entries["messages.all.all.count"] ??
        0;
      const connections = entries["connections.all.peak"] ?? 0;
      base.push({
        dimension: "realtime_messages_month",
        limit: freeLimits.realtime_messages_month ?? 6_000_000,
        used: messages,
        reserved: 0,
        source: "dashboard",
        resetsAt: monthEnd(),
      });
      base.push({
        dimension: "concurrent_connections",
        limit: freeLimits.concurrent_connections ?? 200,
        used: connections,
        reserved: 0,
        source: "dashboard",
        resetsAt: null,
      });
      return { samples: base, measured: true };
    }
  }
  // No stats available: record conservative limit rows as estimates.
  base.push({
    dimension: "realtime_messages_month",
    limit: freeLimits.realtime_messages_month ?? 6_000_000,
    used: 0,
    reserved: 0,
    source: "estimate",
    resetsAt: monthEnd(),
  });
  base.push({
    dimension: "concurrent_connections",
    limit: freeLimits.concurrent_connections ?? 200,
    used: 0,
    reserved: 0,
    source: "estimate",
    resetsAt: null,
  });
  return { samples: base, measured: false };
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
  const measured = false;
  if (managementKey && projectRef) {
    const realtime = (await fetchJson(
      `https://api.supabase.com/v1/projects/${encodeURIComponent(projectRef)}/config/realtime`,
      { authorization: `Bearer ${managementKey}` },
    )) as { max_concurrent_users?: number } | null;
    if (realtime && typeof realtime.max_concurrent_users === "number") {
      maxConnections = realtime.max_concurrent_users;
    }
  }
  // Usage history endpoint is not available on this plan: used = 0, estimate.
  const samples: SampleInput[] = [
    {
      dimension: "concurrent_connections",
      limit: maxConnections,
      used: 0,
      reserved: 0,
      source: "estimate",
      resetsAt: null,
    },
    {
      dimension: "realtime_messages_month",
      limit: freeLimits.realtime_messages_month ?? 2_000_000,
      used: 0,
      reserved: 0,
      source: "estimate",
      resetsAt: monthEnd(),
    },
    {
      dimension: "database_storage_gb",
      limit: freeLimits.database_storage_gb ?? 0.5,
      used: 0,
      reserved: 0,
      source: "estimate",
      resetsAt: null,
    },
  ];
  return { samples, measured };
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
  let measured = false;
  let computeHoursUsed = 0;
  let storageUsed = 0;
  if (!projectId) {
    // Account candidate without a project: record only the plan limits.
    return {
      samples: [
        {
          dimension: "compute_hours_month",
          limit: freeLimits.compute_hours_month ?? 100,
          used: 0,
          reserved: 0,
          source: "estimate",
          resetsAt: monthEnd(),
        },
      ],
      measured: false,
    };
  }
  if (apiKey && projectId) {
    // The free plan does not expose consumption history (404 on this API).
    // Probe it with org_id when available; otherwise keep usage as an estimate.
    const query = orgId ? `org_id=${encodeURIComponent(orgId)}&` : "";
    const history = (await fetchJson(
      `https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}/consumption_history?${query}from=${encodeURIComponent(new Date(Date.now() - 30 * 86_400_000).toISOString())}&granularity=monthly`,
      { authorization: `Bearer ${apiKey}` },
    )) as {
      periods?: Array<{ consumption?: Array<{ metrics?: Record<string, number> }> }>;
    } | null;
    const metrics = history?.periods?.[0]?.consumption?.[0]?.metrics;
    if (metrics) {
      measured = true;
      computeHoursUsed = Number(metrics.compute_time_seconds ?? 0) / 3600;
      storageUsed = Number(metrics.synthetic_storage_size_bytes ?? 0) / 1024 ** 3;
    }
  }
  const samples: SampleInput[] = [
    {
      dimension: "compute_hours_month",
      limit: freeLimits.compute_hours_month ?? 100,
      used: computeHoursUsed,
      reserved: 0,
      source: measured ? "dashboard" : "estimate",
      resetsAt: monthEnd(),
    },
    {
      dimension: "database_storage_gb",
      limit: freeLimits.storage_gb ?? 0.5,
      used: storageUsed,
      reserved: 0,
      source: measured ? "dashboard" : "estimate",
      resetsAt: null,
    },
  ];
  return { samples, measured };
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
        result.measured ? "measured" : "estimate"
      }) admission=${combineAdmission(assessments)}`,
    );
  }
  console.log(`recorded ${total} quota samples`);
  process.exit(0);
}

main().catch((error) => {
  console.error("collect-quota failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
