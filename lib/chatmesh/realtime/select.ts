import { eq, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import {
  admissionRank,
  combineAdmission,
  prefersOtherProvider,
  worstUsageRatio,
} from "@/lib/chatmesh/quota/engine";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";
import { channelsFor } from "./channels";
import { signWsToken } from "./token";
import type { RealtimeClientConfig, RealtimeClientProvider } from "./client-types";

/**
 * Dynamic realtime provider selection.
 *
 * No provider is permanently primary. Every request computes eligible realtime
 * nodes from the registry (owner approved, verified, healthy/warning, quota
 * admission not decline/drain/stop). Safety ranks first: admission level and
 * utilization come before priority, so a high-priority exhausted node can never
 * beat a less-utilized eligible provider. A freshly recovered node (NOVA
 * returning or a replacement) has a short stabilization delay before it takes
 * priority traffic again.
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
const STABILIZATION_MS = 5 * 60_000;

function tokenAuthUrl(providerParam: string, conversationId?: string | null): string {
  const query = new URLSearchParams({ provider: providerParam });
  if (conversationId) query.set("conversation", conversationId);
  return `/api/chatmesh/realtime/token?${query.toString()}`;
}

function envFallbackProviders(
  userId: string,
  channels: string[],
  conversationId?: string | null,
  _sessionId?: string | null,
): RealtimeClientProvider[] {
  const providers: RealtimeClientProvider[] = [];
  const ablyKeys = [
    { name: "env-1", key: process.env.CHAT_ABLY_API_KEY, ref: "CHAT_ABLY_API_KEY" },
    { name: "env-2", key: process.env.CHAT_ABLY_API_KEY_2, ref: "CHAT_ABLY_API_KEY_2" },
  ].filter((entry): entry is { name: string; key: string; ref: string } =>
    Boolean(entry.key),
  );
  for (const entry of ablyKeys) {
    const appId = entry.key.split(".")[0]?.split(":")[0] ?? "";
    if (!appId) continue;
    providers.push({
      id: `env:ably:${appId}`,
      adapter: "ably",
      appId,
      channels,
      clientId: `user:${userId}`,
      authUrl: tokenAuthUrl(`env:ably:${appId}`, conversationId),
    });
  }
  const supabaseUrl = process.env.CHAT_SUPABASE_URL;
  const supabaseAnon =
    process.env.CHAT_SUPABASE_ANON_KEY ?? process.env.CHAT_SUPABASE_PUBLISHABLE_KEY;
  const supabaseJwtSecret = process.env.CHAT_SUPABASE_JWT_SECRET;
  if (supabaseUrl && supabaseAnon && supabaseJwtSecret) {
    providers.push({
      id: "env:supabase",
      adapter: "supabase",
      url: supabaseUrl,
      anonKey: supabaseAnon,
      channels,
      private: true,
      tokenUrl: tokenAuthUrl("env:supabase", conversationId),
    });
  }
  return providers;
}

function supabaseRealtimeReady(nodeConfig: Record<string, unknown>): boolean {
  const envRef =
    typeof nodeConfig.jwtSecretEnv === "string"
      ? nodeConfig.jwtSecretEnv
      : "CHAT_SUPABASE_JWT_SECRET";
  return Boolean(process.env[envRef]);
}

/**
 * Builds the client realtime configuration for one user, optionally including
 * one conversation channel. The caller is responsible for verifying that the
 * user is a member of `conversationId`.
 */
export async function buildRealtimeClientConfig(input: {
  userId: string;
  conversationId?: string | null;
  sessionId?: string | null;
}): Promise<RealtimeClientConfig> {
  const channels = channelsFor(input);
  const cacheKey = `${input.userId}:${input.conversationId ?? ""}:${input.sessionId ? "s" : ""}:${channels.join(",")}`;
  const cached = cache().get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const disabled: RealtimeClientConfig = {
    enabled: false,
    mode: "polling",
    providers: [],
    scopeKey: `user:${input.userId}`,
  };

  let config: RealtimeClientConfig = disabled;
  try {
    const db = getDb();
    const nodes = await db.select().from(providerNodes);

    if (nodes.length === 0) {
      const providers = envFallbackProviders(
        input.userId,
        channels,
        input.conversationId,
        input.sessionId,
      );
      config =
        providers.length > 0
          ? {
              enabled: true,
              mode: "realtime",
              providers,
              scopeKey: `user:${input.userId}`,
            }
          : disabled;
      cache().set(cacheKey, { value: config, expiresAt: Date.now() + CACHE_TTL_MS });
      return config;
    }

    const realtimeNodes = nodes.filter((node) => node.roles.includes("realtime"));
    if (realtimeNodes.length === 0) {
      cache().set(cacheKey, { value: disabled, expiresAt: Date.now() + CACHE_TTL_MS });
      return disabled;
    }

    // Latest telemetry per node (DISTINCT ON) so one noisy node cannot starve
    // another node out of the limited row window.
    const telemetryRowsRaw = await db.execute(sql`
      select distinct on (node_id) node_id, captured_at, payload
      from node_telemetry
      order by node_id, captured_at desc
    `);
    const telemetryRows = (
      Array.isArray(telemetryRowsRaw)
        ? telemetryRowsRaw
        : ((telemetryRowsRaw as unknown as { rows?: unknown[] }).rows ?? [])
    ) as Array<{
      node_id: string;
      captured_at: Date | string;
      payload: Record<string, unknown>;
    }>;
    const telemetryByNode = new Map<
      string,
      { capturedAt: Date; payload: Record<string, unknown> }
    >();
    for (const row of telemetryRows) {
      telemetryByNode.set(row.node_id, {
        capturedAt: new Date(row.captured_at),
        payload: row.payload ?? {},
      });
    }

    const scored: {
      node: (typeof nodes)[number];
      level: string;
      preferOther: boolean;
      worstUsage: number;
      stateRank: number;
      stabilizing: boolean;
    }[] = [];
    for (const node of realtimeNodes) {
      if (!node.ownerApproved) continue;
      if (node.state !== "healthy" && node.state !== "warning") continue;
      // A node cannot serve unless it went through verification.
      if (!node.verifiedAt && node.kind !== "cloudflare-do") continue;
      const assessments = await latestQuotaAssessments(db, node.id);
      const level = combineAdmission(assessments);
      if (level === "decline" || level === "drain" || level === "stop") continue;
      if (node.kind === "supabase" && !supabaseRealtimeReady(node.config)) continue;

      const telemetry = telemetryByNode.get(node.id);
      const freshTelemetry =
        telemetry && Date.now() - telemetry.capturedAt.getTime() <= 5 * 60_000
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
      // Gradual traffic restoration: a node that just became healthy waits
      // out the stabilization window behind stable peers.
      const stabilizing =
        node.state === "healthy" &&
        node.lastHealthyAt !== null &&
        Date.now() - new Date(node.lastHealthyAt).getTime() < STABILIZATION_MS;

      scored.push({
        node,
        level,
        preferOther: prefersOtherProvider(assessments),
        worstUsage: worstUsageRatio(assessments),
        stateRank: stateRank + (stabilizing ? 2 : 0),
        stabilizing,
      });
    }

    // Safety before priority: state/admission rank, admission level, usage
    // ratio, stabilization, then priority and name.
    scored.sort(
      (a, b) =>
        a.stateRank - b.stateRank ||
        admissionRank(a.level as never, a.preferOther) -
          admissionRank(b.level as never, b.preferOther) ||
        a.worstUsage - b.worstUsage ||
        b.node.priority - a.node.priority ||
        a.node.name.localeCompare(b.node.name),
    );

    const providers: RealtimeClientProvider[] = [];
    for (const { node } of scored) {
      if (node.kind === "ably") {
        const apiKey = node.secretRef
          ? process.env[node.secretRef]
          : process.env.CHAT_ABLY_API_KEY;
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
        const anonKey = process.env[keyEnv];
        if (!url || !anonKey) continue;
        providers.push({
          id: node.id,
          adapter: "supabase",
          url,
          anonKey,
          channels,
          private: true,
          tokenUrl: tokenAuthUrl(node.id, input.conversationId),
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
        const audience =
          (typeof node.config.audience === "string" && node.config.audience) || node.name;
        try {
          providers.push({
            id: node.id,
            adapter: "websocket",
            url: endpoint,
            token: signWsToken({
              userId: input.userId,
              channels,
              ttlSeconds: 3600,
              audience,
              sessionId: input.sessionId ?? undefined,
            }),
            channels,
            audience,
            refreshUrl: tokenAuthUrl(node.id, input.conversationId),
          });
        } catch {
          // token secret missing: skip
        }
      }
    }

    config =
      providers.length > 0
        ? {
            enabled: true,
            mode: "realtime",
            providers,
            scopeKey: `user:${input.userId}`,
          }
        : disabled;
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
