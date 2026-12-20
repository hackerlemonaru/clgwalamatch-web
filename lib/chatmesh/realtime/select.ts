import { desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { nodeTelemetry, providerNodes } from "@/lib/db/schema";
import { combineAdmission } from "@/lib/chatmesh/quota/engine";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";
import { channelsFor } from "./channels";
import { signWsToken } from "./token";
import type { RealtimeClientConfig, RealtimeClientProvider } from "./client-types";

/**
 * Dynamic realtime provider selection.
 *
 * No provider is permanently primary. Every request computes the eligible
 * realtime nodes from the registry (owner approved, healthy/warning, quota
 * admission not decline/drain/stop), ordered by priority, admission level and
 * quota headroom. The browser tries providers in that order and fails over to
 * the next on a connection failure. The list is cached briefly (10 s) so app
 * page renders do not re-query the registry on every navigation.
 */

type CacheEntry = { value: RealtimeClientConfig; expiresAt: number };
const globalForRealtime = globalThis as unknown as {
  __cwmRealtimeCache?: Map<string, CacheEntry>;
};
function cache(): Map<string, CacheEntry> {
  if (!globalForRealtime.__cwmRealtimeCache) {
    globalForRealtime.__cwmRealtimeCache = new Map();
  }
  return globalForRealtime.__cwmRealtimeCache;
}

const CACHE_TTL_MS = 10_000;

function admissionRank(level: string): number {
  return level === "allow" ? 0 : level === "warn" ? 1 : 9;
}

function tokenAuthUrl(providerParam: string, conversationId?: string | null): string {
  const query = new URLSearchParams({ provider: providerParam });
  if (conversationId) query.set("conversation", conversationId);
  return `/api/chatmesh/realtime/token?${query.toString()}`;
}

function envFallbackProviders(
  userId: string,
  channels: string[],
  conversationId?: string | null,
): RealtimeClientProvider[] {
  const providers: RealtimeClientProvider[] = [];
  const ablyKeys = [
    { name: "env-1", key: process.env.CHAT_ABLY_API_KEY },
    { name: "env-2", key: process.env.CHAT_ABLY_API_KEY_2 },
  ].filter((entry): entry is { name: string; key: string } => Boolean(entry.key));
  for (const entry of ablyKeys) {
    const appId = entry.key.split(".")[0]?.split(":")[0] ?? "";
    if (!appId) continue;
    providers.push({
      id: `env:ably:${appId}`,
      adapter: "ably",
      appId,
      channels,
      clientId: `user:${userId}`,
      authUrl: tokenAuthUrl(`env:${appId}`, conversationId),
    });
  }
  const supabaseUrl = process.env.CHAT_SUPABASE_URL;
  const supabaseAnon =
    process.env.CHAT_SUPABASE_ANON_KEY ?? process.env.CHAT_SUPABASE_PUBLISHABLE_KEY;
  if (supabaseUrl && supabaseAnon) {
    providers.push({
      id: "env:supabase",
      adapter: "supabase",
      url: supabaseUrl,
      anonKey: supabaseAnon,
      channels,
    });
  }
  return providers;
}

/**
 * Builds the client realtime configuration for one user, optionally including
 * one conversation channel. The caller is responsible for verifying that the
 * user is a member of `conversationId`.
 */
export async function buildRealtimeClientConfig(input: {
  userId: string;
  conversationId?: string | null;
}): Promise<RealtimeClientConfig> {
  const channels = channelsFor(input);
  const cacheKey = `${input.userId}:${input.conversationId ?? ""}:${channels.join(",")}`;
  const cached = cache().get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const disabled: RealtimeClientConfig = {
    enabled: false,
    mode: "polling",
    providers: [],
  };

  let config: RealtimeClientConfig = disabled;
  try {
    const db = getDb();
    const nodes = await db.select().from(providerNodes);

    if (nodes.length === 0) {
      // Fresh environment before registry seeding: use all env-configured providers.
      const providers = envFallbackProviders(
        input.userId,
        channels,
        input.conversationId,
      );
      config =
        providers.length > 0 ? { enabled: true, mode: "realtime", providers } : disabled;
      cache().set(cacheKey, { value: config, expiresAt: Date.now() + CACHE_TTL_MS });
      return config;
    }

    const realtimeNodes = nodes.filter((node) => node.roles.includes("realtime"));
    if (realtimeNodes.length === 0) {
      // Registry exists and has no realtime nodes: treat as intentionally disabled.
      cache().set(cacheKey, { value: disabled, expiresAt: Date.now() + CACHE_TTL_MS });
      return disabled;
    }

    const realtimeIds = realtimeNodes.map((node) => node.id);
    const telemetryByNode = new Map<
      string,
      { capturedAt: Date; payload: Record<string, unknown> }
    >();
    if (realtimeIds.length > 0) {
      const recent = await db
        .select({
          nodeId: nodeTelemetry.nodeId,
          capturedAt: nodeTelemetry.capturedAt,
          payload: nodeTelemetry.payload,
        })
        .from(nodeTelemetry)
        .where(inArray(nodeTelemetry.nodeId, realtimeIds))
        .orderBy(desc(nodeTelemetry.capturedAt))
        .limit(Math.max(20, realtimeIds.length * 4));
      for (const row of recent) {
        if (!telemetryByNode.has(row.nodeId)) {
          telemetryByNode.set(row.nodeId, {
            capturedAt: row.capturedAt,
            payload: row.payload,
          });
        }
      }
    }

    const scored: {
      node: (typeof nodes)[number];
      level: string;
      worstUsage: number;
      stateRank: number;
    }[] = [];
    for (const node of realtimeNodes) {
      if (!node.ownerApproved) continue;
      if (node.state !== "healthy" && node.state !== "warning") continue;
      const assessments = await latestQuotaAssessments(db, node.id);
      const level = combineAdmission(assessments);
      if (level === "decline" || level === "drain" || level === "stop") continue;

      // NOVA telemetry can pre-empt registry state lag. Under memory pressure
      // new realtime work is not assigned to the laptop; a deferred job flag
      // deprioritizes it behind healthy cloud providers without dropping it.
      const telemetry = telemetryByNode.get(node.id);
      const freshTelemetry =
        telemetry && Date.now() - new Date(telemetry.capturedAt).getTime() <= 5 * 60_000
          ? telemetry.payload
          : null;
      const nova = freshTelemetry?.nova as Record<string, unknown> | undefined;
      const network = freshTelemetry?.network as Record<string, unknown> | undefined;
      if (
        freshTelemetry &&
        (nova?.reduceNewWorkloads === true || network?.gatewayReachable === false)
      ) {
        continue;
      }
      const constrained = freshTelemetry && nova?.deferOptionalJobs === true;
      const stateRank = (node.state === "healthy" ? 0 : 1) + (constrained ? 1 : 0);

      const worstUsage = assessments.reduce(
        (max, item) => Math.max(max, item.usageRatio),
        0,
      );
      scored.push({ node, level, worstUsage, stateRank });
    }

    scored.sort(
      (a, b) =>
        a.stateRank - b.stateRank ||
        b.node.priority - a.node.priority ||
        admissionRank(a.level) - admissionRank(b.level) ||
        a.worstUsage - b.worstUsage ||
        a.node.name.localeCompare(b.node.name),
    );

    const providers: RealtimeClientProvider[] = [];
    for (const { node } of scored) {
      if (node.kind === "ably") {
        const apiKey =
          (node.secretRef ? process.env[node.secretRef] : undefined) ??
          process.env.CHAT_ABLY_API_KEY;
        if (!apiKey) continue;
        const appId = apiKey.split(".")[0]?.split(":")[0] ?? "";
        if (!appId) continue;
        providers.push({
          id: node.id,
          adapter: "ably",
          appId,
          channels,
          clientId: `user:${input.userId}`,
          authUrl: tokenAuthUrl(node.id, input.conversationId),
        });
        continue;
      }
      if (node.kind === "supabase") {
        const url =
          (typeof node.config.url === "string" && node.config.url) ||
          process.env.CHAT_SUPABASE_URL;
        const keyEnv =
          typeof node.config.anonKeyEnv === "string"
            ? node.config.anonKeyEnv
            : "CHAT_SUPABASE_ANON_KEY";
        const anonKey =
          process.env[keyEnv] ??
          process.env.CHAT_SUPABASE_ANON_KEY ??
          process.env.CHAT_SUPABASE_PUBLISHABLE_KEY;
        if (!url || !anonKey) continue;
        providers.push({
          id: node.id,
          adapter: "supabase",
          url,
          anonKey,
          channels,
        });
        continue;
      }
      if (
        node.kind === "laptop-gateway" ||
        node.kind === "websocket" ||
        node.kind === "laptop-ws"
      ) {
        const endpoint =
          (typeof node.config.wsUrl === "string" && node.config.wsUrl) ||
          (node.endpoint
            ? `${node.endpoint
                .replace(/\/$/, "")
                .replace(/^https:/, "wss:")
                .replace(/^http:/, "ws:")}/ws`
            : process.env.CHAT_LAPTOP_WS_URL);
        if (!endpoint) continue;
        try {
          providers.push({
            id: node.id,
            adapter: "websocket",
            url: endpoint,
            token: signWsToken({ userId: input.userId, channels, ttlSeconds: 3600 }),
            channels,
          });
        } catch {
          // token secret missing: skip
        }
      }
    }

    config =
      providers.length > 0 ? { enabled: true, mode: "realtime", providers } : disabled;
  } catch {
    // Registry/DB unavailable must never break the page: fall back to polling.
    config = disabled;
  }

  cache().set(cacheKey, { value: config, expiresAt: Date.now() + CACHE_TTL_MS });
  return config;
}

/** True when the user is one of the two members of this match. */
export async function isConversationMember(
  conversationId: string,
  userId: string,
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) return false;
  const db = getDb();
  const rows = await db.execute(
    sql`select 1 from matches where id = ${conversationId} and (user_a = ${userId} or user_b = ${userId}) limit 1`,
  );
  return Array.isArray(rows) && rows.length > 0;
}

/** Test seam: clears the in-memory provider selection cache. */
export function resetRealtimeConfigCache(): void {
  cache().clear();
}

export type { RealtimeClientConfig };
export { eq };
