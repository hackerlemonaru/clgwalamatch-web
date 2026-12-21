import { createHash } from "node:crypto";
import { and, eq, or, sql } from "drizzle-orm";
import { getDb, type Database } from "@/lib/db";
import {
  attachmentIntents,
  blocks,
  matches,
  providerNodes,
  users,
} from "@/lib/db/schema";
import { ensureConversation, type Tx } from "@/lib/chatmesh/core/chat";
import { DatabaseMesh, type Placement } from "./mesh";
import { DatabaseNodeAdapter } from "./adapters";
import { withWriterContext } from "./context";

export type MeshRouteErrorCode = "UNAVAILABLE" | "PAUSED" | "NOT_FOUND" | "CONFIG";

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

type NodeDef = { id: string; name: string; url: string };
type AppMeshContext = {
  mode: "mesh";
  mesh: DatabaseMesh;
  control: Database;
  adapters: Map<string, DatabaseNodeAdapter>;
  nodes: NodeDef[];
  initialNodeId: string | null;
};

const globalForRouter = globalThis as unknown as {
  __cwmAppMesh?: Promise<AppMeshContext>;
  __cwmAppMeshKey?: string;
  __cwmProvisioned?: Map<string, { writer: string; epoch: number }>;
  __cwmProvisioning?: Map<string, Promise<void>>;
  __cwmReplicatorStarted?: boolean;
  __cwmReplicationTimers?: Map<string, ReturnType<typeof setTimeout>>;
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

function rawNodeDefsFromEnv(): { defs: Omit<NodeDef, "id">[]; ids: (string | null)[] } {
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
      defs: parsed.map((n) => ({ name: n.name ?? n.id ?? "node", url: n.url })),
      ids: parsed.map((n) => (n.id && n.id !== n.name ? n.id : null)),
    };
  }
  const defs: Omit<NodeDef, "id">[] = [];
  const ids: (string | null)[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const url = process.env[`CHATMESH_DB_NODE_${i}_URL`];
    if (!url) continue;
    const name = process.env[`CHATMESH_DB_NODE_${i}_NAME`] ?? `node-${i}`;
    const id = process.env[`CHATMESH_DB_NODE_${i}_ID`] ?? null;
    defs.push({ name, url });
    ids.push(id);
  }
  if (defs.length > 0) return { defs, ids };
  // Default staging topology: registered A2/A3B nodes and their secret-ref URLs.
  const defaults = [
    { name: "neon-chatmesh-a2", url: process.env.CHAT_NEON_DATABASE_URL_2 ?? "" },
    { name: "neon-chatmesh-a3b", url: process.env.CHAT_NEON_DATABASE_URL_3B ?? "" },
  ].filter((n) => n.url);
  return { defs: defaults, ids: defaults.map(() => null) };
}

async function loadContext(): Promise<AppMeshContext> {
  if (!meshAppRoutingEnabled()) {
    throw new MeshRouteError("CONFIG", "ChatMesh app routing is not enabled");
  }
  const control = getDb();
  const raw = rawNodeDefsFromEnv();
  if (raw.defs.length < 1) {
    throw new MeshRouteError(
      "CONFIG",
      "CHATMESH_APP_MESH=1 requires CHATMESH_DB_NODES or CHATMESH_DB_NODE_<n>_URL",
    );
  }
  const registryRows = await control
    .select({ id: providerNodes.id, name: providerNodes.name })
    .from(providerNodes);
  const nodes: NodeDef[] = [];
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
    if (nodes.some((n) => n.id === row.id)) {
      throw new MeshRouteError("CONFIG", `duplicate DatabaseMesh node id ${row.id}`);
    }
    nodes.push({ id: row.id, name: row.name, url: def.url });
  }
  const adapters = new Map<string, DatabaseNodeAdapter>();
  for (const node of nodes) {
    adapters.set(
      node.id,
      new DatabaseNodeAdapter({
        id: node.id,
        name: node.name,
        url: node.url,
        maxPool: 5,
      }),
    );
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
  return {
    mode: "mesh",
    mesh,
    control,
    adapters,
    nodes,
    initialNodeId: initial?.id ?? null,
  };
}

/** Returns the loaded mesh context (throws CONFIG on bad/missing configuration). */
export async function getAppMeshContext(): Promise<AppMeshContext> {
  if (!meshAppRoutingEnabled()) {
    throw new MeshRouteError("CONFIG", "ChatMesh app routing is not enabled");
  }
  const key = [
    process.env.CHATMESH_DB_NODES ?? "",
    ...Array.from(
      { length: 4 },
      (_, i) => process.env[`CHATMESH_DB_NODE_${i + 1}_URL`] ?? "",
    ),
    process.env.CHAT_NEON_DATABASE_URL_2 ?? "",
    process.env.CHAT_NEON_DATABASE_URL_3B ?? "",
    process.env.CHATMESH_APP_INITIAL_NODE ?? "",
    process.env.DATABASE_URL ?? "",
  ].join("|");
  if (!globalForRouter.__cwmAppMesh || globalForRouter.__cwmAppMeshKey !== key) {
    globalForRouter.__cwmAppMeshKey = key;
    globalForRouter.__cwmAppMesh = loadContext();
    globalForRouter.__cwmProvisioned = new Map();
    globalForRouter.__cwmProvisioning = new Map();
  }
  const ctx = await globalForRouter.__cwmAppMesh;
  // First routed request starts the eventual standby tail loop in-process.
  if (!globalForRouter.__cwmReplicatorStarted) {
    globalForRouter.__cwmReplicatorStarted = true;
    void import("./replication")
      .then((mod) => mod.startMeshReplicator())
      .catch(() => undefined);
  }
  return ctx;
}

/** Test/CLI seam: closes pools and clears cached context. */
export async function resetAppMeshForTests(close = true): Promise<void> {
  const pending = globalForRouter.__cwmAppMesh;
  globalForRouter.__cwmAppMesh = undefined;
  globalForRouter.__cwmAppMeshKey = undefined;
  provisioned().clear();
  provisioning().clear();
  if (pending && close) {
    const ctx = await pending.catch(() => null);
    if (ctx) await Promise.all([...ctx.adapters.values()].map((a) => a.close()));
  }
}

export function explicitInitialNode(ctx: AppMeshContext, partitionKey: string): string {
  if (ctx.initialNodeId) return ctx.initialNodeId;
  const sorted = [...ctx.nodes].sort((a, b) => a.id.localeCompare(b.id));
  const digest = createHash("sha256").update(partitionKey).digest();
  return sorted[digest[0]! % sorted.length]!.id;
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
    try {
      await ctx.mesh.ensurePlacement(partitionKey, nodeId, 1);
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
  try {
    const current = await adapter.readFenceEpoch(partitionKey);
    if (current === null) {
      await adapter.setFenceEpoch(
        partitionKey,
        placement.ownershipEpoch,
        "app-router:init",
      );
    } else if (current < placement.ownershipEpoch) {
      await adapter.setFenceEpoch(
        partitionKey,
        placement.ownershipEpoch,
        "app-router:sync_fence",
      );
    } else if (current > placement.ownershipEpoch) {
      throw new MeshRouteError(
        "PAUSED",
        `Fence epoch ${current} is ahead of placement ${placement.ownershipEpoch}`,
      );
    }
  } catch (error) {
    if (error instanceof MeshRouteError) throw error;
    throw new MeshRouteError(
      "UNAVAILABLE",
      `Writer node unreachable while checking fence: ${safeMessage(error)}`,
    );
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
  const placement = await resolvePlacementForConversation(ctx, matchId);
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
    return placement;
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
    await withWriterContext({ partitionKey, epoch: placement.ownershipEpoch }, () =>
      adapter.db.transaction(async (tx) => {
        await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${partitionKey}, true),
                 set_config('chatmesh.writer_epoch', ${String(placement.ownershipEpoch)}, true)
        `);
        await tx.execute(
          sql`select chatmesh_assert_writer_epoch(${partitionKey}, ${placement.ownershipEpoch}::bigint)`,
        );
        for (const member of members) {
          // Use Drizzle's typed insert so Date parameters are encoded the same
          // way as the rest of the app (raw postgres.js sql does not serialize
          // Date values in the pinned driver version).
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
  return placement;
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
 * Triggers an immediate tail pass for a partition after a committed write
 * (coalesced per partition). This keeps standby RPO low while the background
 * loop provides periodic catch-up; failures never block the acknowledged write.
 */
function schedulePartitionReplication(partitionKey: string): void {
  if (!meshAppRoutingEnabled()) return;
  if (!globalForRouter.__cwmReplicationTimers) {
    globalForRouter.__cwmReplicationTimers = new Map();
  }
  const timers = globalForRouter.__cwmReplicationTimers;
  if (timers.has(partitionKey)) return;
  const timer = setTimeout(() => {
    timers.delete(partitionKey);
    void import("./replication")
      .then((mod) => mod.replicatePartition(partitionKey))
      .then((result) => {
        const failed = result.targets.filter((t) => t.error);
        if (failed.length > 0) {
          console.error(
            "[chatmesh-replication]",
            JSON.stringify({ partitionKey, targets: failed }),
          );
        }
      })
      .catch((error) => {
        console.error("[chatmesh-replication]", String(error).slice(0, 200));
      });
  }, 50);
  timer.unref?.();
  timers.set(partitionKey, timer);
}

/**
 * Runs a transaction on the conversation's authoritative writer with the
 * writer epoch in AsyncLocalStorage. The callback owns the transaction; chat
 * mutations assert the database fence via chatmesh_assert_writer_epoch.
 */
export async function withConversationTransaction<T>(
  matchId: string,
  fn: (tx: Tx, ctx: { db: Database; placement: Placement; nodeId: string }) => Promise<T>,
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
        },
        nodeId: "legacy-control",
      }),
    );
  }
  const placement = await ensureConversationProvisioned(matchId);
  assertSteady(placement);
  const ctx = await getAppMeshContext();
  const adapter = ctx.adapters.get(placement.writerNodeId);
  if (!adapter) throw new MeshRouteError("UNAVAILABLE", "Writer node is not configured");
  try {
    const result = await withWriterContext(
      { partitionKey: placement.partitionKey, epoch: placement.ownershipEpoch },
      () =>
        adapter.db.transaction((tx) =>
          fn(tx as unknown as Tx, {
            db: adapter.db,
            placement,
            nodeId: placement.writerNodeId,
          }),
        ),
    );
    schedulePartitionReplication(placement.partitionKey);
    return result;
  } catch (error) {
    if (error instanceof MeshRouteError) throw error;
    if (
      /chatmesh_assert_writer_epoch|chatmesh_epoch|mesh_writer_paused|connection|timeout|ECONN|ETIMEDOUT|terminat/i.test(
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
      }),
    );
  }
  const placement = await ensureConversationProvisioned(matchId);
  assertSteady(placement);
  const ctx = await getAppMeshContext();
  const adapter = ctx.adapters.get(placement.writerNodeId);
  if (!adapter) throw new MeshRouteError("UNAVAILABLE", "Writer node is not configured");
  try {
    const result = await withWriterContext(
      { partitionKey: placement.partitionKey, epoch: placement.ownershipEpoch },
      () =>
        adapter.db.transaction(async (tx) => {
          await tx.execute(sql`
            select set_config('chatmesh.partition_key', ${placement.partitionKey}, true),
                   set_config('chatmesh.writer_epoch', ${String(placement.ownershipEpoch)}, true)
          `);
          await tx.execute(
            sql`select chatmesh_assert_writer_epoch(${placement.partitionKey}, ${placement.ownershipEpoch}::bigint)`,
          );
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
    });
  }
  const placement = await ensureConversationProvisioned(matchId);
  assertSteady(placement);
  const ctx = await getAppMeshContext();
  const adapter = ctx.adapters.get(placement.writerNodeId);
  if (!adapter) throw new MeshRouteError("UNAVAILABLE", "Writer node is not configured");
  try {
    return await withWriterContext(
      { partitionKey: placement.partitionKey, epoch: placement.ownershipEpoch },
      () => fn(adapter.db, placement),
    );
  } catch (error) {
    if (error instanceof MeshRouteError) throw error;
    throw new MeshRouteError(
      "UNAVAILABLE",
      `Partition read failed: ${safeMessage(error)}`,
    );
  }
}

/** Finds the match id for a message by checking reachable partition nodes. */
export async function resolveMessageMatchId(messageId: string): Promise<string | null> {
  if (!meshAppRoutingEnabled()) return null;
  const ctx = await getAppMeshContext();
  let unreachable = 0;
  for (const adapter of ctx.adapters.values()) {
    try {
      const rows = await adapter.sql<{ match_id: string }[]>`
        select match_id::text as match_id from messages where id = ${messageId}::uuid limit 1
      `;
      if (rows[0]) return rows[0].match_id;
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

/**
 * Replicates block state to every conversation partition shared by the pair.
 * The control DB blocks table stays the global safety authority.
 */
export async function syncBlockPair(
  blocker: string,
  blocked: string,
  present: boolean,
): Promise<void> {
  if (!meshAppRoutingEnabled()) return;
  const control = getDb();
  const rows = await control
    .select({ id: matches.id })
    .from(matches)
    .where(
      or(
        and(eq(matches.userA, blocker), eq(matches.userB, blocked)),
        and(eq(matches.userA, blocked), eq(matches.userB, blocker)),
      ),
    );
  for (const row of rows) {
    await withConversationAdminTransaction(row.id, async (tx) => {
      if (present) {
        await tx.insert(blocks).values({ blocker, blocked }).onConflictDoNothing();
      } else {
        await tx
          .delete(blocks)
          .where(and(eq(blocks.blocker, blocker), eq(blocks.blocked, blocked)));
      }
    });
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

/** Tombstones the account on every configured partition node and revokes leases. */
export async function deleteAccountOnAllMeshNodes(userId: string): Promise<{
  ok: boolean;
  nodes: { nodeId: string; ok: boolean; error?: string }[];
}> {
  if (!meshAppRoutingEnabled()) return { ok: true, nodes: [] };
  const ctx = await getAppMeshContext();
  const result = await ctx.mesh.deleteAccountEverywhere(userId);
  return {
    ok: result.ok,
    nodes: result.nodes.map((n) => ({ nodeId: n.nodeId, ok: n.ok, error: n.error })),
  };
}

/** Legacy/test helper: empty array when mesh routing is off. */
export async function meshControlDb(): Promise<Database> {
  return getDb();
}
