import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { after } from "next/server";
import { getDb, type Database } from "@/lib/db";
import {
  accountErasureRequests,
  attachmentIntents,
  blocks,
  databasePlacements,
  deletionJobs,
  messageRoutes,
  matches,
  partitionReconciliationJobs,
  providerNodes,
  users,
} from "@/lib/db/schema";
import {
  enqueueMatchMediaDeletion,
  ensureConversation,
  type Tx,
} from "@/lib/chatmesh/core/chat";
import { DatabaseMesh, type Placement } from "./mesh";
import { DatabaseNodeAdapter } from "./adapters";
import { nodeRuntimeDatabaseUrl } from "./connection-url";
import { recordAdapterReused, recordRegistryRefresh } from "./instrumentation";
import { withWriterContext } from "./context";
import { withPerf } from "@/lib/chatmesh/observability/perf";
import {
  classifySqlError,
  currentRequestTrace,
  recordDbNode,
  recordPlacement,
} from "@/lib/chatmesh/observability/request-trace";

export type MeshRouteErrorCode =
  "UNAVAILABLE" | "PAUSED" | "NOT_FOUND" | "CONFIG" | "AUTH_REVOKED" | "SAFETY_BLOCKED";

/** Typed routing failure. Never silently falls back to the control DATABASE_URL. */
export class MeshRouteError extends Error {
  readonly code: MeshRouteErrorCode;
  constructor(code: MeshRouteErrorCode, message: string) {
    super(message);
    this.name = "MeshRouteError";
    this.code = code;
  }
}

export function meshRouteErrorCode(error: unknown): MeshRouteErrorCode | null {
  return error instanceof MeshRouteError
    ? error.code
    : error instanceof Error && error.name === "MeshRouteError"
      ? ((error as MeshRouteError).code ?? "UNAVAILABLE")
      : null;
}

type NodeDef = {
  id: string;
  name: string;
  url: string;
  version: number;
  weight: number;
  state: string;
  roles: string[];
  quotaScope: string | null;
  permissions: string[] | null;
  capabilities: string[] | null;
  placementEligible: boolean;
  maxPool: number;
};
export type AppMeshContext = {
  mode: "mesh";
  mesh: DatabaseMesh;
  control: Database;
  adapters: Map<string, DatabaseNodeAdapter>;
  nodes: NodeDef[];
  initialNodeId: string | null;
  registryVersion: string;
  /** Hash of the effective node set/URLs/pool caps; detects env credential swaps. */
  contextKey: string;
  loadedAt: number;
};

const globalForRouter = globalThis as unknown as {
  __cwmAppMesh?: AppMeshContext;
  __cwmAppMeshRefresh?: Promise<AppMeshContext>;
  __cwmAppMeshKey?: string;
  __cwmEnvKey?: string;
  __cwmProvisioned?: Map<string, { writer: string; epoch: number }>;
  __cwmProvisioning?: Map<string, Promise<void>>;
};

function provisioned(): Map<string, { writer: string; epoch: number }> {
  if (!globalForRouter.__cwmProvisioned) globalForRouter.__cwmProvisioned = new Map();
  return globalForRouter.__cwmProvisioned;
}
function provisioning(): Map<string, Promise<void>> {
  if (!globalForRouter.__cwmProvisioning) globalForRouter.__cwmProvisioning = new Map();
  return globalForRouter.__cwmProvisioning;
}

/** Explicit switch. Without it the app runs in documented legacy single-db mode. */
export function meshAppRoutingEnabled(): boolean {
  return ["1", "true", "on"].includes(
    (process.env.CHATMESH_APP_MESH ?? "").toLowerCase(),
  );
}

export function appRoutingMode(): "mesh" | "legacy" {
  return meshAppRoutingEnabled() ? "mesh" : "legacy";
}

const AUTHORITY_LEASE_MS = Math.max(
  1000,
  Math.min(60_000, Number(process.env.CHATMESH_AUTHORITY_LEASE_MS ?? 15_000) || 15_000),
);
/**
 * Clock-skew guard between the control database, the app process and partition
 * nodes. The writer transaction checks its own DB clock against
 * authorityValidUntil, and the app checks locally before reusing a lease. The
 * stored expiry includes this skew allowance; local reuse subtracts it, so a
 * skewed app clock renews early instead of reusing an expired lease or failing
 * closed. Production default is small; staging can raise it when a laptop
 * clock differs from cloud DB clocks.
 */
const AUTHORITY_CLOCK_SKEW_MS = Math.max(
  0,
  Math.min(
    300_000,
    Number(process.env.CHATMESH_AUTHORITY_CLOCK_SKEW_MS ?? 2_000) || 2_000,
  ),
);

function rawNodeDefsFromEnv(): {
  defs: { name: string; url: string }[];
  ids: (string | null)[];
} {
  const json = process.env.CHATMESH_DB_NODES;
  if (json) {
    const parsed = JSON.parse(json) as { id?: string; name?: string; url: string }[];
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new MeshRouteError(
        "CONFIG",
        "CHATMESH_DB_NODES must be a non-empty JSON array",
      );
    }
    return {
      defs: parsed.map((n) => ({ name: n.name ?? n.id ?? "node", url: n.url ?? "" })),
      ids: parsed.map((n) => (n.id && n.id !== n.name ? n.id : null)),
    };
  }
  const defs: { name: string; url: string }[] = [];
  const ids: (string | null)[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const url = process.env[`CHATMESH_DB_NODE_${i}_URL`];
    const name = process.env[`CHATMESH_DB_NODE_${i}_NAME`] ?? `node-${i}`;
    if (!url) continue;
    defs.push({ name, url });
    ids.push(process.env[`CHATMESH_DB_NODE_${i}_ID`] ?? null);
  }
  if (defs.length > 0) return { defs, ids };
  const defaults = [
    { name: "neon-chatmesh-a2", url: process.env.CHAT_NEON_DATABASE_URL_2 ?? "" },
    { name: "neon-chatmesh-a3b", url: process.env.CHAT_NEON_DATABASE_URL_3B ?? "" },
  ].filter((n) => n.url);
  return { defs: defaults, ids: defaults.map(() => null) };
}

function resolveRegistryNodeUrl(
  row: typeof providerNodes.$inferSelect,
  envRef?: string | null,
): string | null {
  if (envRef) return envRef;
  const config = (row.config ?? {}) as Record<string, unknown>;
  const urlEnvCandidates = [
    config.databaseUrlEnv,
    config.urlEnv,
    config.connectionStringEnv,
    row.secretRef,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const key of urlEnvCandidates) {
    const value = process.env[key];
    if (value && /^postgres(ql)?:\/\//.test(value)) return value;
  }
  if (row.endpoint && /^postgres(ql)?:\/\//.test(row.endpoint)) return row.endpoint;
  return null;
}

function nodeWeight(row: { config: unknown }): number {
  const config = (row.config ?? {}) as Record<string, unknown>;
  const raw = Number(config.weight ?? config.placementWeight ?? 1);
  if (!Number.isFinite(raw)) return 1;
  return Math.max(0, Math.min(100, raw));
}

/** Conservative per-node pool cap: default 2, bounded 1..10. */
function nodeMaxPool(row: { config: unknown }): number {
  const config = (row.config ?? {}) as Record<string, unknown>;
  const raw = Number(config.maxPool ?? 2);
  if (!Number.isFinite(raw)) return 2;
  return Math.max(1, Math.min(10, Math.round(raw)));
}

/**
 * Single version formula for both initial load and refresh. Callers must pass
 * the same filtered chat-store rows; realtime-only and compute-only registry
 * rows do not invalidate the mesh context.
 */
function registryVersionOf(
  rows: { id: string; version: number; state: string; config: unknown }[],
): string {
  return rows
    .map(
      (row) =>
        `${row.id}:${row.version}:${row.state}:${nodeWeight(row)}:${nodeMaxPool(row)}`,
    )
    .sort()
    .join(",");
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === "string");
}

function nodeConfig(row: { config: unknown }): Record<string, unknown> {
  return (row.config ?? {}) as Record<string, unknown>;
}

/**
 * P1 placement eligibility: weight-based and deterministic, never random by
 * remaining quota. A contributed account/node participates only when its
 * capabilities, permissions, state and quota scope allow chat writes.
 * Draining/retired/quarantined/read-only nodes stay connected for existing
 * placements but never receive new partitions until a validated migration.
 */
function isPlacementEligible(node: NodeDef): boolean {
  if (!node.placementEligible) return false;
  if (node.weight <= 0) return false;
  if (!["healthy", "warning"].includes(node.state)) return false;
  if (!node.roles.includes("chat-store")) return false;
  if (node.capabilities && !node.capabilities.includes("chat-store")) return false;
  if (node.permissions && !node.permissions.includes("chat-write")) return false;
  return true;
}

function defFromRow(row: typeof providerNodes.$inferSelect, url: string): NodeDef {
  const config = nodeConfig(row);
  return {
    id: row.id,
    name: row.name,
    url,
    version: row.version,
    weight: nodeWeight(row),
    state: row.state,
    roles: Array.isArray(row.roles) ? row.roles : [],
    quotaScope: row.quotaScope ?? null,
    permissions: stringArray(config.permissions),
    capabilities: stringArray(config.capabilities),
    placementEligible:
      config.placementEligible !== false && config.quotaExhausted !== true,
    maxPool: nodeMaxPool(row),
  };
}

/**
 * P1 dynamic registry load. Explicit env node definitions keep working, while
 * registry rows that expose a verified secret-reference URL are discovered at
 * runtime. Nodes in draining/retired/read_only/quarantined stay connected only
 * so existing placements remain readable/stable until a validated migration.
 */
async function loadContext(previous?: AppMeshContext): Promise<AppMeshContext> {
  if (!meshAppRoutingEnabled()) {
    throw new MeshRouteError("CONFIG", "ChatMesh app routing is not enabled");
  }
  const control = getDb();
  const raw = rawNodeDefsFromEnv();
  const registryRows = await control
    .select()
    .from(providerNodes)
    .where(sql`${providerNodes.roles} @> '["chat-store"]'::jsonb`);
  const placementRows = await control
    .select({ writerNodeId: databasePlacements.writerNodeId })
    .from(databasePlacements);
  const nodesWithPlacements = new Set(
    placementRows.map((row) => row.writerNodeId).filter(Boolean),
  );
  if (raw.defs.length < 1 && registryRows.length === 0) {
    throw new MeshRouteError(
      "CONFIG",
      "CHATMESH_APP_MESH=1 requires CHATMESH_DB_NODES, CHATMESH_DB_NODE_<n>_URL or a verified chat-store registry node",
    );
  }
  const nodes: NodeDef[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.defs.length; i += 1) {
    const def = raw.defs[i]!;
    const wantedId = raw.ids[i];
    const row = registryRows.find(
      (item) =>
        (wantedId && item.id === wantedId) || (!wantedId && item.name === def.name),
    );
    if (!row) {
      throw new MeshRouteError(
        "CONFIG",
        `DatabaseMesh node ${wantedId ?? def.name} is not registered in provider_nodes`,
      );
    }
    if (!row.ownerApproved) {
      throw new MeshRouteError(
        "CONFIG",
        `DatabaseMesh node ${row.id} is not owner-approved`,
      );
    }
    if (seenIds.has(row.id)) continue;
    const url = resolveRegistryNodeUrl(row, def.url);
    if (!url) {
      throw new MeshRouteError(
        "CONFIG",
        `No database URL is configured for node ${row.name}`,
      );
    }
    seenIds.add(row.id);
    nodes.push(
      defFromRow(
        row,
        nodeRuntimeDatabaseUrl({
          id: row.id,
          name: row.name,
          directUrl: url,
          config: nodeConfig(row),
        }),
      ),
    );
  }
  // Registry-discovered nodes not already supplied by explicit env definitions.
  for (const row of registryRows) {
    if (seenIds.has(row.id)) continue;
    if (!row.ownerApproved) continue;
    if (!row.verifiedAt) continue;
    // A retired node that still owns placements stays connected so existing
    // ownership is stable until an explicit validated migration; once empty
    // its pool is removed. New placements never choose it.
    if (row.state === "retired" && !nodesWithPlacements.has(row.id)) continue;
    const url = resolveRegistryNodeUrl(row);
    if (!url) continue;
    const def = defFromRow(
      row,
      nodeRuntimeDatabaseUrl({
        id: row.id,
        name: row.name,
        directUrl: url,
        config: nodeConfig(row),
      }),
    );
    // Ineligible contributed nodes connect only when they still own partitions
    // that need stable access until migration; otherwise they are not loaded.
    if (!isPlacementEligible(def) && !nodesWithPlacements.has(row.id)) continue;
    seenIds.add(row.id);
    nodes.push(def);
  }
  const adapters = new Map<string, DatabaseNodeAdapter>();
  try {
    for (const node of nodes) {
      const existing = previous?.adapters.get(node.id);
      if (existing && existing.url === node.url && existing.maxPool === node.maxPool) {
        adapters.set(node.id, existing);
        recordAdapterReused();
        continue;
      }
      adapters.set(
        node.id,
        new DatabaseNodeAdapter({
          id: node.id,
          name: node.name,
          url: node.url,
          maxPool: node.maxPool,
        }),
      );
    }
  } catch (error) {
    // A failed context build must not leak pools that were created before the
    // failure; adapters reused from the live context are left untouched.
    for (const [id, adapter] of adapters) {
      if (previous?.adapters.get(id) !== adapter) {
        void adapter.drainAndClose().catch(() => undefined);
      }
    }
    throw error;
  }
  const mesh = new DatabaseMesh({ controlDb: control, nodes: [...adapters.values()] });
  const initialRaw = process.env.CHATMESH_APP_INITIAL_NODE ?? null;
  const initial = initialRaw
    ? (nodes.find((n) => n.id === initialRaw || n.name === initialRaw) ?? null)
    : null;
  if (initialRaw && !initial) {
    throw new MeshRouteError(
      "CONFIG",
      `CHATMESH_APP_INITIAL_NODE ${initialRaw} does not match a configured node`,
    );
  }
  const registryVersion = registryVersionOf(registryRows);
  const contextKey = createHash("sha256")
    .update(
      JSON.stringify({
        initialNodeId: initial?.id ?? null,
        nodes: nodes
          .map((node) => ({
            id: node.id,
            name: node.name,
            version: node.version,
            state: node.state,
            weight: node.weight,
            maxPool: node.maxPool,
            roles: node.roles,
            placementEligible: node.placementEligible,
            permissions: node.permissions,
            capabilities: node.capabilities,
            urlHash: createHash("sha256").update(node.url).digest("hex"),
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      }),
    )
    .digest("hex");
  return {
    mode: "mesh",
    mesh,
    control,
    adapters,
    nodes,
    initialNodeId: initial?.id ?? null,
    registryVersion,
    contextKey,
    loadedAt: Date.now(),
  };
}

const NODE_REFRESH_MS = Math.max(
  1000,
  Number(process.env.CHATMESH_NODE_REFRESH_MS ?? 30_000) || 30_000,
);

async function performRefresh(input: {
  forceBuild: boolean;
  checkFreshness: boolean;
}): Promise<AppMeshContext> {
  const startedAt = Date.now();
  const previous = globalForRouter.__cwmAppMesh;
  try {
    if (
      input.checkFreshness &&
      previous &&
      Date.now() - previous.loadedAt < NODE_REFRESH_MS
    ) {
      return previous;
    }
    // B107: initial load and refresh use the same filtered loader and
    // contextKey. Realtime-only and compute-only registry rows are excluded;
    // URL or credential changes are part of contextKey even when the registry
    // version does not change.
    const next = await loadContext(previous);
    if (previous && next.contextKey === previous.contextKey) {
      previous.loadedAt = Date.now();
      recordRegistryRefresh({ durationMs: Date.now() - startedAt, changed: false });
      return previous;
    }
    const retired = previous
      ? [...previous.adapters.entries()]
          .filter(([id, adapter]) => next.adapters.get(id) !== adapter)
          .map(([, adapter]) => adapter)
      : [];
    globalForRouter.__cwmAppMesh = next;
    globalForRouter.__cwmAppMeshKey = next.contextKey;
    recordRegistryRefresh({
      durationMs: Date.now() - startedAt,
      changed: true,
    });
    for (const adapter of retired) {
      void adapter.drainAndClose().catch((error) => {
        console.error("[chatmesh-mesh-retire]", adapter.id, String(error).slice(0, 200));
      });
    }
    return next;
  } catch (error) {
    recordRegistryRefresh({
      durationMs: Date.now() - startedAt,
      changed: false,
      failed: true,
    });
    throw error;
  }
}

/**
 * Refreshes the registry view at runtime. New eligible nodes become usable,
 * draining/retired nodes stop receiving new placements, unchanged adapters are
 * reused, and replaced/removed pools drain in-flight transactions before close.
 * Concurrent callers share one single-flight refresh; a failed load clears the
 * in-flight promise so a later call can recover. Existing placement ownership
 * is never moved implicitly.
 */
export async function refreshAppMeshContext(force = false): Promise<AppMeshContext> {
  if (globalForRouter.__cwmAppMeshRefresh) {
    return globalForRouter.__cwmAppMeshRefresh;
  }
  const previous = globalForRouter.__cwmAppMesh;
  if (!force && previous && Date.now() - previous.loadedAt < NODE_REFRESH_MS) {
    return previous;
  }
  const promise = performRefresh({ forceBuild: force, checkFreshness: !force });
  globalForRouter.__cwmAppMeshRefresh = promise;
  try {
    return await promise;
  } finally {
    if (globalForRouter.__cwmAppMeshRefresh === promise) {
      globalForRouter.__cwmAppMeshRefresh = undefined;
    }
  }
}

/** Returns the loaded mesh context (throws CONFIG on bad/missing configuration). */
export async function getAppMeshContext(): Promise<AppMeshContext> {
  if (!meshAppRoutingEnabled()) {
    throw new MeshRouteError("CONFIG", "ChatMesh app routing is not enabled");
  }
  // Hash all database-related env values so credential/URL replacement is
  // detected immediately without logging or exposing the values.
  const envKey = createHash("sha256")
    .update(
      JSON.stringify({
        init: process.env.CHATMESH_APP_INITIAL_NODE ?? "",
        vars: Object.keys(process.env)
          .filter(
            (key) =>
              /DATABASE|NEON|POSTGRES|^CHATMESH_DB_|^CHATMESH_.*_URL$/i.test(key) ||
              key === "CHATMESH_DB_NODES",
          )
          .sort()
          .map((key) => [key, process.env[key] ?? ""]),
      }),
    )
    .digest("hex");
  const envChanged = globalForRouter.__cwmEnvKey !== envKey;
  if (envChanged) {
    globalForRouter.__cwmEnvKey = undefined;
    globalForRouter.__cwmProvisioned = new Map();
    globalForRouter.__cwmProvisioning = new Map();
  }
  if (!globalForRouter.__cwmAppMesh || envChanged) {
    const ctx = await refreshAppMeshContext(true);
    globalForRouter.__cwmEnvKey = envKey;
    return ctx;
  }
  const ctx = globalForRouter.__cwmAppMesh;
  if (Date.now() - ctx.loadedAt >= NODE_REFRESH_MS) {
    return refreshAppMeshContext();
  }
  return ctx;
}

/** Test/CLI seam: closes pools and clears cached context. */
export async function resetAppMeshForTests(close = true): Promise<void> {
  const inflight = globalForRouter.__cwmAppMeshRefresh;
  if (inflight) await inflight.catch(() => null);
  const ctx = globalForRouter.__cwmAppMesh;
  globalForRouter.__cwmAppMesh = undefined;
  globalForRouter.__cwmAppMeshRefresh = undefined;
  globalForRouter.__cwmAppMeshKey = undefined;
  globalForRouter.__cwmEnvKey = undefined;
  provisioned().clear();
  provisioning().clear();
  if (ctx && close) {
    await Promise.all([...ctx.adapters.values()].map((a) => a.close()));
  }
}

/** Weighted rendezvous placement: deterministic per partition, stable on change. */
export function weightedNodeForPartition(
  nodes: { id: string; weight: number }[],
  partitionKey: string,
): string | null {
  let best: { id: string; score: number } | null = null;
  for (const node of nodes) {
    if (node.weight <= 0) continue;
    const digest = createHash("sha256").update(`${partitionKey}:${node.id}`).digest();
    // Use 52 bits to a (0,1] unit value; weighted rendezvous picks -ln(u)/w.
    const unit =
      (digest.readUInt32BE(0) * 2 ** 20 + (digest.readUInt32BE(4) >>> 12)) / 2 ** 52;
    const u = unit > 0 ? unit : Number.MIN_VALUE;
    const score = -Math.log(u) / node.weight;
    if (!best || score < best.score) best = { id: node.id, score };
  }
  return best?.id ?? null;
}

export function explicitInitialNode(ctx: AppMeshContext, partitionKey: string): string {
  if (ctx.initialNodeId) {
    const initial = ctx.nodes.find((node) => node.id === ctx.initialNodeId);
    if (initial && isPlacementEligible(initial)) return initial.id;
  }
  const eligible = ctx.nodes.filter(isPlacementEligible);
  const chosen = weightedNodeForPartition(eligible, partitionKey);
  if (chosen) return chosen;
  throw new MeshRouteError(
    "UNAVAILABLE",
    "No eligible mesh node is available for new partitions",
  );
}

/** Resolves the partition placement, assigning a stable initial node if absent. */
export async function resolvePlacementForConversation(
  ctx: AppMeshContext,
  matchId: string,
): Promise<Placement> {
  const partitionKey = DatabaseMesh.partitionForConversation(matchId);
  let placement = await ctx.mesh.getPlacement(partitionKey);
  if (!placement) {
    const nodeId = explicitInitialNode(ctx, partitionKey);
    // A bucket can retain a writer fence from an earlier placement that was
    // removed. New ownership must start strictly above that fence instead of
    // reusing epoch 1 and failing closed forever.
    let initialEpoch = 1;
    const chosen = ctx.adapters.get(nodeId);
    if (chosen) {
      const fence = await chosen.readFenceRow(partitionKey).catch(() => null);
      if (fence && fence.activeEpoch >= initialEpoch) {
        initialEpoch = fence.activeEpoch + 1;
      }
    }
    try {
      await ctx.mesh.ensurePlacement(partitionKey, nodeId, initialEpoch);
    } catch {
      // Concurrent first-use creation: re-read below.
    }
    placement = await ctx.mesh.getPlacement(partitionKey);
    if (!placement) {
      throw new MeshRouteError(
        "UNAVAILABLE",
        `Could not create placement for ${partitionKey}`,
      );
    }
  }
  if (placement.migrationState !== "steady") {
    throw new MeshRouteError(
      "PAUSED",
      `Partition ${partitionKey} is paused (${placement.migrationState})`,
    );
  }
  return placement;
}

/**
 * B76/B77/B79 bounded writer authority. Every routed write refreshes or reuses
 * a short control-plane lease and carries its fencing token + expiry into the
 * writer transaction. If the control plane fails over, the old lease expires
 * and the old writer rejects new starts even if an app instance can still
 * reach it.
 */
export async function prepareWriterAuthority(
  ctx: AppMeshContext,
  currentPlacement: Placement,
): Promise<Placement> {
  let placement = currentPlacement;
  if (placement.migrationState !== "steady") {
    throw new MeshRouteError(
      "PAUSED",
      `Partition ${placement.partitionKey} is paused (${placement.migrationState})`,
    );
  }
  let token = placement.fencingToken ?? randomUUID();
  const validUntil =
    (placement.authorityValidUntil?.getTime() ?? 0) - AUTHORITY_CLOCK_SKEW_MS;
  if (placement.fencingToken === token && validUntil > Date.now() + 1000) {
    return placement;
  }
  // B90: renewal bumps the placement version, so it and a failover claim CAS
  // are mutually exclusive. A concurrent renewal conflict re-reads the fresh
  // placement instead of using stale authority data.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const updated = await ctx.control
      .update(databasePlacements)
      .set({
        authorityValidUntil: sql`now() + (${AUTHORITY_LEASE_MS + AUTHORITY_CLOCK_SKEW_MS} * interval '1 millisecond')`,
        authorityHolder: `app:${process.pid}`,
        fencingToken: token,
        version: sql`${databasePlacements.version} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(databasePlacements.partitionKey, placement.partitionKey),
          eq(databasePlacements.writerNodeId, placement.writerNodeId),
          eq(databasePlacements.ownershipEpoch, placement.ownershipEpoch),
          eq(databasePlacements.version, placement.version),
          eq(databasePlacements.migrationState, "steady"),
        ),
      )
      .returning({
        version: databasePlacements.version,
        authorityValidUntil: databasePlacements.authorityValidUntil,
        fencingToken: databasePlacements.fencingToken,
      });
    const row = updated[0];
    if (row && row.authorityValidUntil) {
      return {
        ...placement,
        version: row.version,
        fencingToken: row.fencingToken ?? token,
        authorityValidUntil: new Date(row.authorityValidUntil),
      };
    }
    const fresh = await ctx.mesh.getPlacement(placement.partitionKey);
    if (
      !fresh ||
      fresh.migrationState !== "steady" ||
      fresh.writerNodeId !== placement.writerNodeId ||
      fresh.ownershipEpoch !== placement.ownershipEpoch
    ) {
      throw new MeshRouteError(
        "PAUSED",
        `Partition ${placement.partitionKey} authority changed during write`,
      );
    }
    if (
      fresh.fencingToken &&
      (fresh.authorityValidUntil?.getTime() ?? 0) - AUTHORITY_CLOCK_SKEW_MS >
        Date.now() + 1000
    ) {
      return fresh;
    }
    placement = fresh;
    token = fresh.fencingToken ?? randomUUID();
  }
  throw new MeshRouteError(
    "PAUSED",
    `Partition ${placement.partitionKey} authority could not be renewed`,
  );
}

async function ensureFence(
  ctx: AppMeshContext,
  partitionKey: string,
  placement: Placement,
): Promise<void> {
  const adapter = ctx.adapters.get(placement.writerNodeId);
  if (!adapter) {
    throw new MeshRouteError(
      "UNAVAILABLE",
      `Node ${placement.writerNodeId} is not configured`,
    );
  }
  const token = placement.fencingToken ?? null;
  try {
    let row = await adapter.readFenceRow(partitionKey);
    if (!row) {
      let initError: unknown = null;
      try {
        await adapter.setFenceEpoch(
          partitionKey,
          placement.ownershipEpoch,
          "app-router:init",
          { fencingToken: token },
        );
      } catch (error) {
        // Concurrent first-use provisioning may initialize the same epoch.
        // The re-read below decides whether the winner matches this placement.
        initError = error;
      }
      row = await adapter.readFenceRow(partitionKey);
      if (!row) {
        throw initError ?? new Error(`Fence row missing for ${partitionKey}`);
      }
    }
    let current = row;
    if (current.activeEpoch < placement.ownershipEpoch) {
      await adapter.setFenceEpoch(
        partitionKey,
        placement.ownershipEpoch,
        "app-router:sync_fence",
        { fencingToken: token },
      );
      const refreshed = await adapter.readFenceRow(partitionKey);
      if (!refreshed) throw new Error(`Fence row missing for ${partitionKey}`);
      current = refreshed;
    }
    if (current.activeEpoch > placement.ownershipEpoch) {
      throw new MeshRouteError(
        "PAUSED",
        `Fence epoch ${current.activeEpoch} is ahead of placement ${placement.ownershipEpoch}`,
      );
    }
    if (current.activeEpoch === placement.ownershipEpoch && token) {
      await adapter.ensureFenceToken(partitionKey, placement.ownershipEpoch, token);
    }
  } catch (error) {
    if (error instanceof MeshRouteError) throw error;
    throw new MeshRouteError(
      "UNAVAILABLE",
      `Writer node unreachable while checking fence: ${safeMessage(error)}`,
    );
  }
}

function writerContextFor(placement: Placement) {
  return {
    partitionKey: placement.partitionKey,
    epoch: placement.ownershipEpoch,
    fencingToken: placement.fencingToken,
    authorityValidUntil: placement.authorityValidUntil
      ? placement.authorityValidUntil.getTime()
      : null,
  };
}

/**
 * B86 global security check. User status (banned/frozen/deleted) and blocks
 * are authoritative in the control database; a stale partition copy can never
 * re-enable a blocked, banned or deleted account. One indexed query.
 */
export async function assertGlobalChatAccess(
  matchId: string,
  userId: string,
  options: { allowBlocked?: boolean } = {},
): Promise<void> {
  const control = getDb();
  const result = await control.execute(sql`
    select u.account_status as account_status,
           u.deleted_at as deleted_at,
           m.id::text as match_id,
           case when m.user_a = ${userId} then m.user_b else m.user_a end as other_id,
           exists (
             select 1 from blocks b
              where (b.blocker = ${userId} and b.blocked = case when m.user_a = ${userId} then m.user_b else m.user_a end)
                 or (b.blocker = case when m.user_a = ${userId} then m.user_b else m.user_a end and b.blocked = ${userId})
           ) as blocked
      from matches m
      join users u on u.id = ${userId}
     where m.id = ${matchId}::uuid
       and (m.user_a = ${userId} or m.user_b = ${userId})
     limit 1
  `);
  const rows = (
    Array.isArray(result)
      ? result
      : ((result as unknown as { rows?: unknown[] }).rows ?? [])
  ) as {
    account_status: string;
    deleted_at: Date | string | null;
    match_id: string;
    other_id: string;
    blocked: boolean;
  }[];
  const row = rows[0];
  if (!row) {
    throw new MeshRouteError("NOT_FOUND", `Conversation ${matchId} not found`);
  }
  if (row.account_status !== "active" || row.deleted_at) {
    throw new MeshRouteError("AUTH_REVOKED", `Account ${userId} is not active`);
  }
  if (!options.allowBlocked && row.blocked) {
    throw new MeshRouteError("SAFETY_BLOCKED", `Conversation ${matchId} is blocked`);
  }
}

/**
 * Ensures the conversation's partition has a placement, fence epoch and only
 * the scoped membership rows required by chat foreign keys. Global identity,
 * auth, profiles and discovery data remain authoritative in the control DB and
 * are not copied.
 */
export async function ensureConversationProvisioned(matchId: string): Promise<Placement> {
  const ctx = await getAppMeshContext();
  const partitionKey = DatabaseMesh.partitionForConversation(matchId);
  let placement = await resolvePlacementForConversation(ctx, matchId);
  placement = await prepareWriterAuthority(ctx, placement);
  const cached = provisioned().get(matchId);
  if (
    cached &&
    cached.writer === placement.writerNodeId &&
    cached.epoch === placement.ownershipEpoch
  ) {
    return placement;
  }
  const inflight = provisioning().get(matchId);
  if (inflight) {
    await inflight;
    return (await prepareWriterAuthority(ctx, placement)) ?? placement;
  }
  const task = (async () => {
    const [match] = await ctx.control
      .select()
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1);
    if (!match)
      throw new MeshRouteError("NOT_FOUND", `Conversation ${matchId} not found`);
    const members = await ctx.control
      .select()
      .from(users)
      .where(or(eq(users.id, match.userA), eq(users.id, match.userB)));
    if (members.length < 2) {
      throw new MeshRouteError(
        "NOT_FOUND",
        `Conversation members not found for ${matchId}`,
      );
    }
    await ensureFence(ctx, partitionKey, placement);
    const adapter = ctx.adapters.get(placement.writerNodeId)!;
    await withWriterContext(writerContextFor(placement), () =>
      adapter.db.transaction(async (tx) => {
        await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${partitionKey}, true),
                 set_config('chatmesh.writer_epoch', ${String(placement.ownershipEpoch)}, true)
        `);
        if (placement.fencingToken && placement.authorityValidUntil) {
          await tx.execute(
            sql`select chatmesh_assert_writer_authority(${partitionKey}, ${placement.ownershipEpoch}::bigint, ${placement.fencingToken}, ${placement.authorityValidUntil.toISOString()}::timestamptz)`,
          );
        } else {
          await tx.execute(
            sql`select chatmesh_assert_writer_epoch(${partitionKey}, ${placement.ownershipEpoch}::bigint)`,
          );
        }
        for (const member of members) {
          const scoped = {
            id: member.id,
            name: member.name,
            email: member.email,
            emailVerified: member.emailVerified,
            image: member.image,
            ageVerifiedAt: member.ageVerifiedAt,
            deletedAt: member.deletedAt,
            consentAt: member.consentAt,
            gender: member.gender,
            isDemo: member.isDemo,
            accountStatus: member.accountStatus,
            createdAt: member.createdAt,
            updatedAt: member.updatedAt,
          };
          await tx
            .insert(users)
            .values(scoped)
            .onConflictDoUpdate({
              target: users.id,
              set: {
                name: scoped.name,
                email: scoped.email,
                emailVerified: scoped.emailVerified,
                image: scoped.image,
                ageVerifiedAt: scoped.ageVerifiedAt,
                deletedAt: scoped.deletedAt,
                gender: scoped.gender,
                accountStatus: scoped.accountStatus,
                updatedAt: scoped.updatedAt,
              },
            });
        }
        await tx
          .insert(matches)
          .values({
            id: match.id,
            userA: match.userA,
            userB: match.userB,
            source: match.source,
            createdAt: match.createdAt,
          })
          .onConflictDoUpdate({
            target: matches.id,
            set: { userA: match.userA, userB: match.userB, source: match.source },
          });
        await ensureConversation(tx as unknown as Tx, {
          matchId: match.id,
          userA: match.userA,
          userB: match.userB,
        });
      }),
    );
    provisioned().set(matchId, {
      writer: placement.writerNodeId,
      epoch: placement.ownershipEpoch,
    });
  })();
  provisioning().set(matchId, task);
  try {
    await task;
  } catch (error) {
    if (error instanceof MeshRouteError) throw error;
    throw new MeshRouteError(
      "UNAVAILABLE",
      `Could not provision conversation on its partition: ${safeMessage(error)}`,
    );
  } finally {
    provisioning().delete(matchId);
  }
  // Return a fresh authority lease for the caller's own write transaction.
  const fresh = await resolvePlacementForConversation(ctx, matchId);
  return prepareWriterAuthority(ctx, fresh);
}

/** Explicit provisioning entry for match creation. */
export async function provisionConversation(matchId: string): Promise<Placement | null> {
  if (!meshAppRoutingEnabled()) return null;
  return ensureConversationProvisioned(matchId);
}

function safeMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error).slice(0, 240);
  const cause = (error as Error & { cause?: unknown }).cause;
  const causeText =
    cause instanceof Error
      ? ` (${cause.message})`
      : cause && typeof cause === "object" && "message" in cause
        ? ` (${String((cause as { message: unknown }).message)})`
        : "";
  return `${error.message.slice(0, 180)}${causeText}`.slice(0, 360);
}

function assertSteady(placement: Placement): void {
  if (placement.migrationState !== "steady") {
    throw new MeshRouteError(
      "PAUSED",
      `Partition ${placement.partitionKey} is paused (${placement.migrationState})`,
    );
  }
}

/**
 * B74 event-driven wakeup. Durable replication work was already recorded in
 * the writer transaction by the capture trigger; this only schedules an
 * immediate best-effort tail pass. There is no unconditional polling loop.
 */
export function schedulePartitionReplication(partitionKey: string): void {
  if (!meshAppRoutingEnabled()) return;
  const run = () => {
    void import("./replication")
      .then((mod) => mod.replicatePartition(partitionKey, { trigger: "write" }))
      .then((result) => {
        const failed = result.targets.filter((t) => t.error);
        if (failed.length > 0) {
          console.error(
            "[chatmesh-replication]",
            JSON.stringify({ partitionKey, targets: failed }).slice(0, 500),
          );
        }
      })
      .catch((error) => {
        console.error("[chatmesh-replication]", String(error).slice(0, 200));
      });
  };
  try {
    after(() => run());
  } catch {
    // CLI/tests outside a request scope: a single short-lived task wakes the
    // standby; durable work plus the maintenance sweep recover missed runs.
    const timer = setTimeout(run, 10);
    timer.unref?.();
  }
}

/**
 * Runs a transaction on the conversation's authoritative writer with the
 * writer epoch, fencing token and bounded authority lease in AsyncLocalStorage.
 */
export async function withConversationTransaction<T>(
  matchId: string,
  fn: (tx: Tx, ctx: { db: Database; placement: Placement; nodeId: string }) => Promise<T>,
  options: { actorId?: string; allowBlocked?: boolean } = {},
): Promise<T> {
  if (!meshAppRoutingEnabled()) {
    const db = getDb();
    return db.transaction((tx) =>
      fn(tx as unknown as Tx, {
        db,
        placement: {
          partitionKey: process.env.CHATMESH_PARTITION ?? "default",
          writerNodeId: "legacy-control",
          canonicalNodeId: null,
          ownershipEpoch: Math.max(
            1,
            Number(process.env.CHATMESH_WRITER_EPOCH ?? 1) || 1,
          ),
          routeEpoch: 1,
          version: 1,
          replicationState: "caught_up",
          migrationState: "steady",
          fencingToken: null,
          authorityValidUntil: null,
        },
        nodeId: "legacy-control",
      }),
    );
  }
  if (options.actorId) {
    await assertGlobalChatAccess(matchId, options.actorId, {
      allowBlocked: options.allowBlocked,
    });
  }
  const placement = await withPerf("placement_lookup", () =>
    ensureConversationProvisioned(matchId),
  );
  assertSteady(placement);
  const ctx = await withPerf("placement_context", () => getAppMeshContext());
  const adapter = ctx.adapters.get(placement.writerNodeId);
  if (!adapter) throw new MeshRouteError("UNAVAILABLE", "Writer node is not configured");
  try {
    const result = await withPerf("sql_transaction", () =>
      withWriterContext(writerContextFor(placement), () =>
        adapter.db.transaction((tx) =>
          fn(tx as unknown as Tx, {
            db: adapter.db,
            placement,
            nodeId: placement.writerNodeId,
          }),
        ),
      ),
    );
    schedulePartitionReplication(placement.partitionKey);
    return result;
  } catch (error) {
    if (error instanceof MeshRouteError) throw error;
    if (
      /chatmesh_assert_writer_epoch|chatmesh_stale_writer|chatmesh_writer_authority|chatmesh_epoch|mesh_writer_paused|connection|timeout|ECONN|ETIMEDOUT|terminat/i.test(
        String(error),
      )
    ) {
      throw new MeshRouteError(
        "UNAVAILABLE",
        `Partition writer failed: ${safeMessage(error)}`,
      );
    }
    throw error;
  }
}

/**
 * Admin/non-chat transaction on the partition writer: sets replication context
 * and asserts the fence first. Use for block sync, provisioning cleanup, etc.
 */
export async function withConversationAdminTransaction<T>(
  matchId: string,
  fn: (tx: Tx, placement: Placement) => Promise<T>,
): Promise<T> {
  if (!meshAppRoutingEnabled()) {
    const db = getDb();
    return db.transaction((tx) =>
      fn(tx as unknown as Tx, {
        partitionKey: process.env.CHATMESH_PARTITION ?? "default",
        writerNodeId: "legacy-control",
        canonicalNodeId: null,
        ownershipEpoch: Math.max(1, Number(process.env.CHATMESH_WRITER_EPOCH ?? 1) || 1),
        routeEpoch: 1,
        version: 1,
        replicationState: "caught_up",
        migrationState: "steady",
        fencingToken: null,
        authorityValidUntil: null,
      }),
    );
  }
  const placement = await withPerf("placement_lookup", () =>
    ensureConversationProvisioned(matchId),
  );
  assertSteady(placement);
  const ctx = await withPerf("placement_context", () => getAppMeshContext());
  const adapter = ctx.adapters.get(placement.writerNodeId);
  if (!adapter) throw new MeshRouteError("UNAVAILABLE", "Writer node is not configured");
  try {
    const result = await withWriterContext(writerContextFor(placement), () =>
      adapter.db.transaction(async (tx) => {
        await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${placement.partitionKey}, true),
                 set_config('chatmesh.writer_epoch', ${String(placement.ownershipEpoch)}, true)
        `);
        if (placement.fencingToken && placement.authorityValidUntil) {
          await tx.execute(
            sql`select chatmesh_assert_writer_authority(${placement.partitionKey}, ${placement.ownershipEpoch}::bigint, ${placement.fencingToken}, ${placement.authorityValidUntil.toISOString()}::timestamptz)`,
          );
        } else {
          await tx.execute(
            sql`select chatmesh_assert_writer_epoch(${placement.partitionKey}, ${placement.ownershipEpoch}::bigint)`,
          );
        }
        return fn(tx as unknown as Tx, placement);
      }),
    );
    schedulePartitionReplication(placement.partitionKey);
    return result;
  } catch (error) {
    if (error instanceof MeshRouteError) throw error;
    throw new MeshRouteError(
      "UNAVAILABLE",
      `Partition admin transaction failed: ${safeMessage(error)}`,
    );
  }
}

/** Read-only callback on the authoritative writer (paused during transfer). */
export async function withConversationRead<T>(
  matchId: string,
  fn: (db: Database, placement: Placement) => Promise<T>,
  options: { actorId?: string; allowBlocked?: boolean } = {},
): Promise<T> {
  if (!meshAppRoutingEnabled()) {
    const db = getDb();
    return fn(db, {
      partitionKey: process.env.CHATMESH_PARTITION ?? "default",
      writerNodeId: "legacy-control",
      canonicalNodeId: null,
      ownershipEpoch: Math.max(1, Number(process.env.CHATMESH_WRITER_EPOCH ?? 1) || 1),
      routeEpoch: 1,
      version: 1,
      replicationState: "caught_up",
      migrationState: "steady",
      fencingToken: null,
      authorityValidUntil: null,
    });
  }
  if (options.actorId) {
    await assertGlobalChatAccess(matchId, options.actorId, {
      allowBlocked: options.allowBlocked,
    });
  }
  const trace = currentRequestTrace();
  const placementStarted = performance.now();
  let placement: Placement;
  try {
    placement = await withPerf("placement_lookup", () =>
      ensureConversationProvisioned(matchId),
    );
    recordPlacement(trace, performance.now() - placementStarted, placement.writerNodeId);
  } catch (error) {
    recordPlacement(trace, performance.now() - placementStarted, null);
    if (trace && !trace.sqlErrorClass) {
      trace.sqlErrorClass = classifySqlError(error).className;
    }
    throw error;
  }
  assertSteady(placement);
  const ctx = await withPerf("placement_context", () => getAppMeshContext());
  const adapter = ctx.adapters.get(placement.writerNodeId);
  if (!adapter) throw new MeshRouteError("UNAVAILABLE", "Writer node is not configured");
  recordDbNode(trace, placement.writerNodeId);
  try {
    return await withPerf("sql_read", () =>
      withWriterContext(writerContextFor(placement), () => fn(adapter.db, placement)),
    );
  } catch (error) {
    if (trace && !trace.sqlErrorClass) {
      const classified = classifySqlError(error);
      trace.sqlErrorClass = classified.className;
      if (classified.lockWaitMs !== null) {
        trace.lockWaitMs = (trace.lockWaitMs ?? 0) + classified.lockWaitMs;
      }
    }
    if (error instanceof MeshRouteError) throw error;
    throw new MeshRouteError(
      "UNAVAILABLE",
      `Partition read failed: ${safeMessage(error)}`,
    );
  }
}

/** P1 indexed lookup: message_routes first, bounded fallback scan + repair. */
export async function resolveMessageMatchId(messageId: string): Promise<string | null> {
  if (!meshAppRoutingEnabled()) return null;
  const control = getDb();
  const [route] = await control
    .select({ matchId: messageRoutes.matchId })
    .from(messageRoutes)
    .where(eq(messageRoutes.messageId, messageId))
    .limit(1);
  if (route) return route.matchId;
  const ctx = await getAppMeshContext();
  let unreachable = 0;
  for (const adapter of ctx.adapters.values()) {
    try {
      const rows = await adapter.sql<{ match_id: string }[]>`
        select match_id::text as match_id from messages where id = ${messageId}::uuid limit 1
      `;
      if (rows[0]) {
        await recordMessageRoute({
          messageId,
          matchId: rows[0].match_id,
        }).catch(() => undefined);
        return rows[0].match_id;
      }
    } catch {
      unreachable += 1;
    }
  }
  if (unreachable === ctx.adapters.size) {
    throw new MeshRouteError(
      "UNAVAILABLE",
      "No partition node reachable to resolve message",
    );
  }
  return null;
}

/** Maintains the indexed message route record used by edit/delete/hide. */
export async function recordMessageRoute(input: {
  messageId: string;
  matchId: string;
}): Promise<void> {
  if (!meshAppRoutingEnabled()) return;
  const control = getDb();
  const partitionKey = DatabaseMesh.partitionForConversation(input.matchId);
  const [placement] = await control
    .select({
      writerNodeId: databasePlacements.writerNodeId,
      ownershipEpoch: databasePlacements.ownershipEpoch,
    })
    .from(databasePlacements)
    .where(eq(databasePlacements.partitionKey, partitionKey))
    .limit(1);
  await control
    .insert(messageRoutes)
    .values({
      messageId: input.messageId,
      matchId: input.matchId,
      partitionKey,
      writerNodeId: placement?.writerNodeId ?? null,
      ownershipEpoch: Number(placement?.ownershipEpoch ?? 1),
    })
    .onConflictDoUpdate({
      target: messageRoutes.messageId,
      set: {
        matchId: input.matchId,
        partitionKey,
        writerNodeId: placement?.writerNodeId ?? null,
        ownershipEpoch: Number(placement?.ownershipEpoch ?? 1),
      },
    });
}

/** Copies a single completed upload intent onto the conversation partition. */
export async function copyAttachmentIntentToPartition(
  tx: Tx,
  mediaKey: string,
  userId: string,
  kind: string,
): Promise<void> {
  if (!meshAppRoutingEnabled()) return;
  const [intent] = await getDb()
    .select()
    .from(attachmentIntents)
    .where(
      and(
        eq(attachmentIntents.objectKey, mediaKey),
        eq(attachmentIntents.userId, userId),
        eq(attachmentIntents.kind, kind),
        eq(attachmentIntents.status, "complete"),
      ),
    )
    .limit(1);
  if (!intent) return;
  await tx
    .insert(attachmentIntents)
    .values(intent)
    .onConflictDoUpdate({
      target: attachmentIntents.objectKey,
      set: {
        status: intent.status,
        messageId: intent.messageId,
        completedAt: intent.completedAt,
        expiresAt: intent.expiresAt,
      },
    });
}

async function applyBlockToConversation(
  matchId: string,
  blocker: string,
  blocked: string,
  present: boolean,
): Promise<void> {
  await withConversationAdminTransaction(matchId, async (tx) => {
    if (present) {
      await tx.insert(blocks).values({ blocker, blocked }).onConflictDoNothing();
    } else {
      await tx
        .delete(blocks)
        .where(and(eq(blocks.blocker, blocker), eq(blocks.blocked, blocked)));
    }
  });
}

async function deliverBlockToMatches(
  blocker: string,
  blocked: string,
  present: boolean,
  matchIds?: string[],
): Promise<{ ok: boolean; matched: number; error?: string }> {
  const control = getDb();
  const rows =
    matchIds && matchIds.length > 0
      ? matchIds.map((id) => ({ id }))
      : await control
          .select({ id: matches.id })
          .from(matches)
          .where(
            or(
              and(eq(matches.userA, blocker), eq(matches.userB, blocked)),
              and(eq(matches.userA, blocked), eq(matches.userB, blocker)),
            ),
          );
  let matched = 0;
  let error: string | undefined;
  for (const row of rows) {
    try {
      await applyBlockToConversation(row.id, blocker, blocked, present);
      matched += 1;
    } catch (caught) {
      error = caught instanceof Error ? caught.message.slice(0, 300) : String(caught);
    }
  }
  return { ok: !error, matched, error };
}

/**
 * B86 durable block propagation. The control `blocks` table is authoritative;
 * every shared partition gets the change now, and any failure leaves a durable
 * reconciliation job that the maintenance/reconcile worker retries.
 */
export async function syncBlockPair(
  blocker: string,
  blocked: string,
  present: boolean,
  matchIds?: string[],
): Promise<void> {
  if (!meshAppRoutingEnabled()) return;
  const control = getDb();
  const [job] = await control
    .insert(partitionReconciliationJobs)
    .values({
      kind: present ? "block" : "unblock",
      userId: blocker,
      partnerId: blocked,
      payload: { present, matchIds: matchIds ?? [] },
    })
    .returning({ id: partitionReconciliationJobs.id });
  const delivered = await deliverBlockToMatches(
    blocker,
    blocked,
    present,
    matchIds,
  ).catch((error) => ({ ok: false, matched: 0, error: String(error).slice(0, 300) }));
  if (job) {
    await control
      .update(partitionReconciliationJobs)
      .set(
        delivered.ok
          ? { status: "done", completedAt: new Date(), attempts: 1 }
          : {
              status: "pending",
              attempts: 1,
              lastError: delivered.error ?? "partition_unreachable",
              nextAttemptAt: new Date(Date.now() + 30_000),
            },
      )
      .where(eq(partitionReconciliationJobs.id, job.id));
  }
}

/** Authoritative list of match ids for a user, from the control DB. */
export async function listUserMatchIds(userId: string): Promise<string[]> {
  const rows = await getDb()
    .select({ id: matches.id })
    .from(matches)
    .where(or(eq(matches.userA, userId), eq(matches.userB, userId)));
  return rows.map((row) => row.id);
}

/** Deduplicated media keys for a user's sent chat messages across partitions. */
export async function listUserMediaKeysOnMesh(userId: string): Promise<string[]> {
  if (!meshAppRoutingEnabled()) return [];
  const ctx = await getAppMeshContext();
  const keys = new Set<string>();
  for (const adapter of ctx.adapters.values()) {
    try {
      const rows = await adapter.sql<{ media_key: string }[]>`
        select distinct media_key from messages
        where sender = ${userId} and media_key is not null
      `;
      for (const row of rows) keys.add(row.media_key);
    } catch {
      // One unreachable node must not hide keys on the other node.
    }
  }
  return [...keys];
}

/** Per-node list used by media authorization, cleanup and outbox workers. */
export async function meshNodeDatabases(): Promise<
  { nodeId: string; db: Database; sql: DatabaseNodeAdapter["sql"] }[]
> {
  if (!meshAppRoutingEnabled()) return [];
  const ctx = await getAppMeshContext();
  return [...ctx.adapters.values()].map((a) => ({ nodeId: a.id, db: a.db, sql: a.sql }));
}

/**
 * B86 durable account erasure across partitions. Every required node must
 * confirm session revocation, realtime-lease revocation, tombstone and removal
 * of the account's conversation rows. Unreachable nodes leave durable jobs and
 * the erasure request stays pending; `ok` is only true when all requirements
 * are satisfied.
 */
export async function deleteAccountOnAllMeshNodes(userId: string): Promise<{
  ok: boolean;
  status: "pending" | "in_progress" | "complete";
  nodes: { nodeId: string; ok: boolean; error?: string }[];
  pendingJobs: number;
}> {
  if (!meshAppRoutingEnabled()) {
    return { ok: true, status: "complete", nodes: [], pendingJobs: 0 };
  }
  const control = getDb();
  const ctx = await getAppMeshContext();
  await control
    .insert(accountErasureRequests)
    .values({
      userId,
      status: "in_progress",
      scope: { nodes: [...ctx.adapters.keys()], media: true, sessions: true },
    })
    .onConflictDoUpdate({
      target: accountErasureRequests.userId,
      set: {
        status: "in_progress",
        attempts: sql`${accountErasureRequests.attempts} + 1`,
        updatedAt: new Date(),
      },
    });
  const nodes: { nodeId: string; ok: boolean; error?: string }[] = [];
  for (const [nodeId] of ctx.adapters) {
    const [job] = await control
      .insert(partitionReconciliationJobs)
      .values({
        kind: "account_erasure",
        userId,
        targetNodeId: nodeId,
        payload: { userId },
      })
      .returning({ id: partitionReconciliationJobs.id });
    try {
      await executeErasureOnNode(nodeId, userId);
      if (job) {
        await control
          .update(partitionReconciliationJobs)
          .set({ status: "done", completedAt: new Date(), attempts: 1 })
          .where(eq(partitionReconciliationJobs.id, job.id));
      }
      nodes.push({ nodeId, ok: true });
    } catch (error) {
      const message =
        error instanceof Error ? error.message.slice(0, 300) : String(error);
      if (job) {
        await control
          .update(partitionReconciliationJobs)
          .set({
            status: "pending",
            attempts: 1,
            lastError: message,
            nextAttemptAt: new Date(Date.now() + 30_000),
          })
          .where(eq(partitionReconciliationJobs.id, job.id));
      }
      nodes.push({ nodeId, ok: false, error: message });
    }
  }
  const evaluation = await evaluateAccountErasure(userId, ctx);
  const complete = nodes.every((node) => node.ok) && evaluation.complete;
  if (!complete && evaluation.complete) {
    // A node call itself failed but its durable job is still pending; ensure
    // the request is not marked complete.
    await control
      .update(accountErasureRequests)
      .set({
        status: "pending",
        completedAt: null,
        lastError: `${nodes.filter((n) => !n.ok).length} node(s) pending`,
        updatedAt: new Date(),
      })
      .where(eq(accountErasureRequests.userId, userId));
  }
  return {
    ok: complete,
    status: complete ? "complete" : "pending",
    nodes,
    pendingJobs: evaluation.pendingJobs + evaluation.mediaOutstanding,
  };
}

/**
 * Re-evaluates account erasure requirements from durable state. Complete only
 * when no erasure/session job is pending, every node is reachable and no
 * deletion_jobs entry (media object) for the account is still pending on the
 * control DB or any partition. Fails closed when a node cannot be checked.
 */
async function evaluateAccountErasure(
  userId: string,
  ctxOverride?: AppMeshContext,
): Promise<{
  complete: boolean;
  pendingJobs: number;
  mediaOutstanding: number;
  unreachableNodes: number;
}> {
  const control = getDb();
  const ctx = ctxOverride ?? (await getAppMeshContext());
  const [pending] = await control
    .select({ count: sql<number>`count(*)::int` })
    .from(partitionReconciliationJobs)
    .where(
      and(
        eq(partitionReconciliationJobs.userId, userId),
        eq(partitionReconciliationJobs.status, "pending"),
        inArray(partitionReconciliationJobs.kind, [
          "account_erasure",
          "session_revocation",
        ]),
      ),
    );
  const pendingJobs = Number(pending?.count ?? 0);
  const [controlMedia] = await control
    .select({ count: sql<number>`count(*)::int` })
    .from(deletionJobs)
    .where(and(eq(deletionJobs.subjectId, userId), ne(deletionJobs.status, "done")));
  let mediaOutstanding = Number(controlMedia?.count ?? 0);
  let unreachableNodes = 0;
  for (const adapter of ctx.adapters.values()) {
    try {
      const rows = await adapter.sql<{ count: string }[]>`
        select count(*)::text as count from deletion_jobs
         where subject_id = ${userId} and status <> 'done'
      `;
      mediaOutstanding += Number(rows[0]?.count ?? 0);
    } catch {
      unreachableNodes += 1;
    }
  }
  const complete = pendingJobs === 0 && mediaOutstanding === 0 && unreachableNodes === 0;
  await control
    .update(accountErasureRequests)
    .set({
      status: complete ? "complete" : "pending",
      completedAt: complete ? new Date() : null,
      lastError: complete
        ? null
        : `${pendingJobs} job(s), ${mediaOutstanding} media job(s), ${unreachableNodes} unreachable node(s) pending`,
      updatedAt: new Date(),
    })
    .where(eq(accountErasureRequests.userId, userId));
  return { complete, pendingJobs, mediaOutstanding, unreachableNodes };
}

/** Re-evaluates incomplete erasure requests (called by maintenance cron). */
export async function reconcileAccountErasureRequests(limit = 50): Promise<{
  checked: number;
  complete: number;
  pending: number;
}> {
  if (!meshAppRoutingEnabled()) return { checked: 0, complete: 0, pending: 0 };
  const control = getDb();
  const ctx = await getAppMeshContext();
  const requests = await control
    .select({ userId: accountErasureRequests.userId })
    .from(accountErasureRequests)
    .where(ne(accountErasureRequests.status, "complete"))
    .limit(limit);
  let complete = 0;
  let pending = 0;
  for (const request of requests) {
    const result = await evaluateAccountErasure(request.userId, ctx);
    if (result.complete) complete += 1;
    else pending += 1;
  }
  return { checked: requests.length, complete, pending };
}

/** Durable session revocation job per mesh node (ban/logout/delete). */
export async function enqueueSessionRevocation(userId: string): Promise<number> {
  if (!meshAppRoutingEnabled()) return 0;
  const control = getDb();
  const ctx = await getAppMeshContext();
  let created = 0;
  for (const nodeId of ctx.adapters.keys()) {
    await control.insert(partitionReconciliationJobs).values({
      kind: "session_revocation",
      userId,
      targetNodeId: nodeId,
      payload: { userId },
    });
    created += 1;
  }
  return created;
}

async function executeErasureOnNode(nodeId: string, userId: string): Promise<void> {
  const ctx = await getAppMeshContext();
  const adapter = ctx.adapters.get(nodeId);
  if (!adapter) throw new Error(`erasure_unknown_node:${nodeId}`);
  await adapter.sql.begin(async (tx) => {
    await tx`select set_config('chatmesh.replication_apply', '1', true)`;
    await tx`update realtime_sessions set state = 'revoked', revoked_at = now(), ended_at = now() where user_id = ${userId} and state = 'active'`;
    await tx`delete from sessions where user_id = ${userId}`;
    // Queue durable object deletion for every chat attachment the user sent or
    // received on this node before removing conversation rows.
    await tx`
      insert into deletion_jobs (subject_type, subject_id, object_key, reason, status)
      select distinct 'account', ${userId}, m.media_key, 'account erasure', 'pending'
        from messages m
        join matches mt on mt.id = m.match_id
       where (mt.user_a = ${userId} or mt.user_b = ${userId})
         and m.media_key is not null
      on conflict do nothing
    `;
    await tx`delete from matches where user_a = ${userId} or user_b = ${userId}`;
    await tx`update users set deleted_at = now(), updated_at = now() where id = ${userId}`;
  });
}

async function executeReconciliationJob(
  job: typeof partitionReconciliationJobs.$inferSelect,
): Promise<void> {
  const ctx = await getAppMeshContext();
  if (job.kind === "block" || job.kind === "unblock") {
    const partner = job.partnerId ?? "";
    const rawMatchIds = (job.payload as { matchIds?: unknown }).matchIds;
    const filteredMatchIds = Array.isArray(rawMatchIds)
      ? rawMatchIds.filter((id): id is string => typeof id === "string")
      : [];
    const matchIds = filteredMatchIds.length > 0 ? filteredMatchIds : undefined;
    const result = await deliverBlockToMatches(
      job.userId ?? "",
      partner,
      job.kind === "block",
      matchIds,
    );
    if (!result.ok) throw new Error(result.error ?? "block_delivery_failed");
    if (job.kind === "block" && matchIds && matchIds.length > 0) {
      for (const matchId of matchIds) {
        await withConversationAdminTransaction(matchId, async (tx) => {
          await enqueueMatchMediaDeletion(tx, {
            matchId,
            actorId: job.userId ?? "system",
            reason: "block",
          });
          await tx.delete(matches).where(eq(matches.id, matchId));
        });
      }
    }
    return;
  }
  if (job.kind === "account_erasure") {
    if (!job.targetNodeId) throw new Error("erasure_job_missing_node");
    await executeErasureOnNode(job.targetNodeId, job.userId ?? "");
    return;
  }
  if (job.kind === "session_revocation") {
    const nodeIds = job.targetNodeId ? [job.targetNodeId] : [...ctx.adapters.keys()];
    let failures = 0;
    let lastError = "";
    for (const nodeId of nodeIds) {
      const adapter = ctx.adapters.get(nodeId);
      if (!adapter) {
        failures += 1;
        lastError = `revocation_unknown_node:${nodeId}`;
        continue;
      }
      try {
        await adapter.sql.begin(async (tx) => {
          await tx`select set_config('chatmesh.replication_apply', '1', true)`;
          await tx`update realtime_sessions set state = 'revoked', revoked_at = now(), ended_at = now() where user_id = ${job.userId} and state = 'active'`;
          await tx`delete from sessions where user_id = ${job.userId}`;
        });
      } catch (error) {
        failures += 1;
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    if (failures > 0) throw new Error(lastError || "session_revocation_node_unreachable");
    return;
  }
  throw new Error(`unknown_reconciliation_kind:${job.kind}`);
}

/**
 * Retries durable security/block/erasure reconciliation jobs with bounded
 * exponential backoff. Called by maintenance and after failed propagation.
 */
export async function runReconciliationJobs(limit = 50): Promise<{
  processed: number;
  done: number;
  failed: number;
}> {
  if (!meshAppRoutingEnabled()) return { processed: 0, done: 0, failed: 0 };
  const control = getDb();
  const due = await control
    .select()
    .from(partitionReconciliationJobs)
    .where(
      and(
        eq(partitionReconciliationJobs.status, "pending"),
        sql`${partitionReconciliationJobs.nextAttemptAt} <= now()`,
      ),
    )
    .limit(limit);
  let done = 0;
  let failed = 0;
  for (const job of due) {
    try {
      await executeReconciliationJob(job);
      done += 1;
      await control
        .update(partitionReconciliationJobs)
        .set({ status: "done", completedAt: new Date(), lastError: null })
        .where(eq(partitionReconciliationJobs.id, job.id));
      if (job.kind === "account_erasure" && job.userId) {
        // Completion is evaluated from durable requirements: no pending jobs,
        // and no pending media deletion job on control or any partition.
        await evaluateAccountErasure(job.userId);
      }
    } catch (error) {
      failed += 1;
      const attempts = job.attempts + 1;
      const backoffMs = Math.min(60 * 60 * 1000, 30_000 * 2 ** Math.min(attempts, 7));
      await control
        .update(partitionReconciliationJobs)
        .set({
          attempts,
          lastError: String(error).slice(0, 500),
          nextAttemptAt: new Date(Date.now() + backoffMs),
        })
        .where(eq(partitionReconciliationJobs.id, job.id));
    }
  }
  return { processed: due.length, done, failed };
}

/** Legacy/test helper: empty array when mesh routing is off. */
export async function meshControlDb(): Promise<Database> {
  return getDb();
}
