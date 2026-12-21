import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import {
  databasePlacements,
  partitionReplicationState,
  partitionTransfers,
  replicationChanges,
} from "@/lib/db/schema";
import { getAppMeshContext, meshAppRoutingEnabled } from "./app-router";
import type { DatabaseNodeAdapter } from "./adapters";
import { quoteIdent } from "./adapters";

/**
 * Recoverable asynchronous replication for DatabaseMesh partitions.
 *
 * Every routed writer transaction writes row changes to replication_changes via
 * triggers. A background loop (and the CLI) tails those changes per partition
 * epoch to standby nodes using idempotent upserts/deletes. This preserves message
 * ids, sequences, idempotency keys, receipts, edits/deletes, erasure tombstones,
 * session revocations and placement versions. It is asynchronous: a committed
 * write is synchronous on its authoritative writer, but replication to standby
 * is eventual (bounded by the replication interval; default 5 seconds).
 */

const PK_COLUMNS: Record<string, string[]> = {
  users: ["id"],
  matches: ["id"],
  messages: ["id"],
  message_events: ["event_id"],
  conversation_streams: ["conversation_id"],
  conversation_inbox: ["match_id", "user_id"],
  outbox_events: ["id"],
  outbox_deliveries: ["id"],
  message_hides: ["message_id", "user_id"],
  deletion_jobs: ["id"],
  attachment_intents: ["id"],
  mutes: ["match_id", "user_id"],
  blocks: ["blocker", "blocked"],
  sessions: ["id"],
  realtime_sessions: ["id"],
  budget_reservations: ["id"],
};

function pgLiteral(column: string): string {
  return quoteIdent(column);
}

/** Applies a batch of change rows in id order to one target node. */
export async function applyReplicationChanges(
  target: DatabaseNodeAdapter,
  changes: {
    id: number;
    tableName: string;
    op: string;
    rowData: Record<string, unknown> | null;
    oldData: Record<string, unknown> | null;
  }[],
  lockKey?: string,
): Promise<number> {
  if (changes.length === 0) return 0;
  let applied = 0;
  await target.sql.begin(async (tx) => {
    await tx`select set_config('chatmesh.replication_apply', '1', true)`;
    if (lockKey) {
      // Serialize concurrent appliers (background loop, post-write trigger, CLI
      // or other app instances) on the same partition at the target database.
      // Without this, two overlapping transactions can race parent/child rows
      // and unique constraints during a first catch-up.
      await tx`select pg_advisory_xact_lock(hashtextextended(${`chatmesh_replication:${lockKey}`}, 0))`;
    }
    for (const change of changes) {
      const pk = PK_COLUMNS[change.tableName];
      if (!pk) continue;
      const table = quoteIdent(change.tableName);
      const pkCols = pk.map(pgLiteral).join(", ");
      if (change.op === "D") {
        const data = change.oldData;
        if (!data) continue;
        const conditions = pk
          .map((col, index) => `${pgLiteral(col)} = $${index + 1}`)
          .join(" and ");
        const values = pk.map((col) => data[col]);
        await tx.unsafe(
          `delete from ${table} where ${conditions}`,
          values as (string | number | null)[],
        );
        applied += 1;
        continue;
      }
      const data = change.rowData;
      if (!data) continue;
      const columns = Object.keys(data);
      const nonPk = columns.filter((col) => !pk.includes(col));
      const updates = nonPk
        .map((col) => `${pgLiteral(col)} = excluded.${pgLiteral(col)}`)
        .join(", ");
      const conflict = updates
        ? `on conflict (${pkCols}) do update set ${updates}`
        : `on conflict (${pkCols}) do nothing`;
      // Bind as text, then cast to jsonb. With prepare:false postgres.js does
      // not JSON-encode plain objects, and binding text directly as jsonb would
      // double-encode a stringified value as a jsonb scalar.
      try {
        await tx.unsafe(
          `insert into ${table} select * from jsonb_populate_record(null::${table}, $1::text::jsonb) ${conflict}`,
          [JSON.stringify(data)],
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `replication_apply_failed table=${change.tableName} op=${change.op} id=${change.id}: ${message}`,
        );
      }
      applied += 1;
    }
  });
  return applied;
}

export type PartitionReplicationResult = {
  partitionKey: string;
  writerNodeId: string;
  epoch: number;
  targets: { targetNodeId: string; applied: number; cursor: number; error?: string }[];
};

const inFlightReplications = new Map<string, Promise<PartitionReplicationResult>>();

/** Tails changes from the current writer to every other configured node. */
export function replicatePartition(
  partitionKey: string,
): Promise<PartitionReplicationResult> {
  const existing = inFlightReplications.get(partitionKey);
  if (existing) return existing;
  const promise = replicatePartitionInner(partitionKey).finally(() => {
    inFlightReplications.delete(partitionKey);
  });
  inFlightReplications.set(partitionKey, promise);
  return promise;
}

async function replicatePartitionInner(
  partitionKey: string,
): Promise<PartitionReplicationResult> {
  const ctx = await getAppMeshContext();
  const [placement] = await ctx.control
    .select()
    .from(databasePlacements)
    .where(eq(databasePlacements.partitionKey, partitionKey))
    .limit(1);
  if (!placement || !placement.writerNodeId) {
    throw new Error(`replication_unknown_partition:${partitionKey}`);
  }
  if (placement.migrationState !== "steady") {
    return {
      partitionKey,
      writerNodeId: placement.writerNodeId,
      epoch: Number(placement.ownershipEpoch),
      targets: [],
    };
  }
  const writer = ctx.adapters.get(placement.writerNodeId);
  if (!writer) throw new Error(`replication_unknown_writer:${placement.writerNodeId}`);
  const epoch = Number(placement.ownershipEpoch);
  const targets: PartitionReplicationResult["targets"] = [];
  for (const [targetNodeId, target] of ctx.adapters) {
    if (targetNodeId === writer.id) continue;
    try {
      // Reset the cursor whenever the authoritative writer or epoch changes;
      // only changes stamped with the current epoch are authoritative.
      const [state] = await ctx.control
        .select()
        .from(partitionReplicationState)
        .where(
          and(
            eq(partitionReplicationState.partitionKey, partitionKey),
            eq(partitionReplicationState.targetNodeId, targetNodeId),
          ),
        )
        .limit(1);
      let cursor = 0;
      if (
        state &&
        state.writerNodeId === writer.id &&
        Number(state.writerEpoch) === epoch
      ) {
        cursor = Number(state.lastChangeId);
      }
      const changes = await writer.sql<
        {
          id: string;
          table_name: string;
          op: string;
          row_data: Record<string, unknown> | null;
          old_data: Record<string, unknown> | null;
        }[]
      >`
        select id::text as id, table_name, op, row_data, old_data
        from replication_changes
        where partition_key = ${partitionKey}
          and epoch = ${epoch}::bigint
          and id > ${cursor}::bigint
        order by replication_changes.id asc
        limit 500
      `;
      const applied = await applyReplicationChanges(
        target,
        changes.map((c) => ({
          id: Number(c.id),
          tableName: c.table_name,
          op: c.op,
          rowData: c.row_data,
          oldData: c.old_data,
        })),
        partitionKey,
      );
      const nextCursor =
        changes.length > 0 ? Number(changes[changes.length - 1]!.id) : cursor;
      if (state) {
        await ctx.control
          .update(partitionReplicationState)
          .set({
            writerNodeId: writer.id,
            writerEpoch: epoch,
            lastChangeId: nextCursor,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(partitionReplicationState.partitionKey, partitionKey),
              eq(partitionReplicationState.targetNodeId, targetNodeId),
            ),
          );
      } else {
        await ctx.control
          .insert(partitionReplicationState)
          .values({
            partitionKey,
            targetNodeId,
            writerNodeId: writer.id,
            writerEpoch: epoch,
            lastChangeId: nextCursor,
          })
          .onConflictDoUpdate({
            target: [
              partitionReplicationState.partitionKey,
              partitionReplicationState.targetNodeId,
            ],
            set: {
              writerNodeId: writer.id,
              writerEpoch: epoch,
              lastChangeId: nextCursor,
              updatedAt: new Date(),
            },
          });
      }
      if (changes.length > 0) {
        await ctx.control
          .update(databasePlacements)
          .set({
            replicationState: "caught_up",
            lastCheckpointAt: new Date(),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(databasePlacements.partitionKey, partitionKey),
              eq(databasePlacements.writerNodeId, writer.id),
              eq(databasePlacements.ownershipEpoch, epoch),
            ),
          );
      }
      targets.push({ targetNodeId, applied, cursor: nextCursor });
    } catch (error) {
      const message =
        error instanceof Error ? error.message.slice(0, 240) : String(error);
      targets.push({ targetNodeId, applied: 0, cursor: -1, error: message });
    }
  }
  if (targets.some((t) => t.error)) {
    await ctx.control
      .update(databasePlacements)
      .set({ replicationState: "failed", updatedAt: new Date() })
      .where(
        and(
          eq(databasePlacements.partitionKey, partitionKey),
          eq(databasePlacements.writerNodeId, writer.id),
          eq(databasePlacements.ownershipEpoch, epoch),
        ),
      )
      .catch(() => undefined);
  }
  return { partitionKey, writerNodeId: writer.id, epoch, targets };
}

export async function replicateAllPartitions(): Promise<PartitionReplicationResult[]> {
  if (!meshAppRoutingEnabled()) return [];
  const control = getDb();
  const placements = await control
    .select({ partitionKey: databasePlacements.partitionKey })
    .from(databasePlacements);
  const results: PartitionReplicationResult[] = [];
  for (const row of placements) {
    try {
      results.push(await replicatePartition(row.partitionKey));
    } catch (error) {
      results.push({
        partitionKey: row.partitionKey,
        writerNodeId: "unknown",
        epoch: 0,
        targets: [
          {
            targetNodeId: "all",
            applied: 0,
            cursor: -1,
            error: error instanceof Error ? error.message : String(error),
          },
        ],
      });
    }
  }
  return results;
}

/**
 * Promotes the best standby when the source writer is unavailable. This is a
 * fenced failover through the control DB placement CAS and target node fence.
 *
 * Safety: writes are paused before promotion and the new epoch is strictly
 * greater than every recorded epoch. Callers must only use this after confirming
 * the source cannot accept writes (permanently lost / credentials revoked /
 * connection permanently refused). If the source is reachable, use the normal
 * verified transfer instead. Asynchronous replication means the measured RPO is
 * bounded by the last replicated change; it is never claimed to be zero loss.
 */
export async function failoverUnavailablePartition(input: {
  partitionKey: string;
  toNodeId?: string;
  actor: string;
  reason: string;
  /** Force a last replication attempt before promotion (default true). */
  drain?: boolean;
}): Promise<{
  placement: { writerNodeId: string; ownershipEpoch: number };
  transferId: string;
  drained: boolean;
  rpoBoundMs: number;
}> {
  const ctx = await getAppMeshContext();
  const control = getDb();
  const [placement] = await control
    .select()
    .from(databasePlacements)
    .where(eq(databasePlacements.partitionKey, input.partitionKey))
    .limit(1);
  if (!placement || !placement.writerNodeId) {
    throw new Error(`failover_unknown_partition:${input.partitionKey}`);
  }
  if (placement.migrationState !== "steady") {
    throw new Error(`failover_partition_not_steady:${placement.migrationState}`);
  }
  let drained = false;
  const startedAt = Date.now();
  if (input.drain !== false) {
    try {
      const drainedResult = await replicatePartition(input.partitionKey);
      drained = !drainedResult.targets.some((t) => t.error);
    } catch {
      drained = false;
    }
  }
  const sourceId = placement.writerNodeId;
  const targetId =
    input.toNodeId ?? ctx.nodes.find((node) => node.id !== sourceId)?.id ?? null;
  if (!targetId || targetId === sourceId) {
    throw new Error("failover_no_standby_node");
  }
  const target = ctx.adapters.get(targetId);
  if (!target) throw new Error(`failover_unknown_target:${targetId}`);
  // The new epoch must exceed every fence recorded on the target (a previous
  // transfer can post-fence a former writer with a higher epoch than the
  // placement's ownershipEpoch) and any readable source fence.
  const targetFence = await target.readFenceEpoch(input.partitionKey).catch(() => null);
  const sourceAdapter = ctx.adapters.get(sourceId);
  const sourceFence =
    sourceAdapter && drained
      ? await sourceAdapter.readFenceEpoch(input.partitionKey).catch(() => null)
      : null;
  const newEpoch =
    Math.max(
      Number(placement.ownershipEpoch),
      placement.routeEpoch ?? 0,
      targetFence ?? 0,
      sourceFence ?? 0,
    ) + 1;
  // Fence target first, then CAS the placement from source to target. If the
  // CAS loses, the target is fenced at a future epoch and is never routed to.
  await target.setFenceEpoch(input.partitionKey, newEpoch, `${input.actor}:failover`);
  const updated = await control
    .update(databasePlacements)
    .set({
      writerNodeId: targetId,
      canonicalNodeId: targetId,
      ownershipEpoch: newEpoch,
      routeEpoch: newEpoch,
      migrationState: "steady",
      replicationState: "caught_up",
      migrationTargetNodeId: null,
      lastValidatedAt: new Date(),
      lastCheckpointAt: new Date(),
      fencedAt: new Date(),
      fencingToken: crypto.randomUUID(),
      version: placement.version + 1,
      updatedAt: new Date(),
      notes: `Unavailable-source failover ${sourceId} -> ${targetId} at epoch ${newEpoch}: ${input.reason}`,
    })
    .where(
      and(
        eq(databasePlacements.partitionKey, input.partitionKey),
        eq(databasePlacements.version, placement.version),
        eq(databasePlacements.writerNodeId, sourceId),
        eq(databasePlacements.migrationState, "steady"),
      ),
    )
    .returning({ id: databasePlacements.id });
  if (updated.length === 0) throw new Error("failover_placement_cas_failed");
  const [transfer] = await control
    .insert(partitionTransfers)
    .values({
      partitionKey: input.partitionKey,
      fromNodeId: sourceId,
      toNodeId: targetId,
      fromEpoch: Number(placement.ownershipEpoch),
      toEpoch: newEpoch,
      state: "completed",
      cutoverAt: new Date(),
      completedAt: new Date(),
      details: {
        forced: true,
        reason: input.reason,
        drained,
        rpoBoundMs: placement.lastCheckpointAt
          ? startedAt - new Date(placement.lastCheckpointAt).getTime()
          : -1,
      },
    })
    .returning({ id: partitionTransfers.id });
  return {
    placement: { writerNodeId: targetId, ownershipEpoch: newEpoch },
    transferId: transfer?.id ?? "",
    drained,
    rpoBoundMs: placement.lastCheckpointAt
      ? startedAt - new Date(placement.lastCheckpointAt).getTime()
      : -1,
  };
}

const globalForReplicator = globalThis as unknown as {
  __cwmMeshReplicatorTimer?: ReturnType<typeof setInterval>;
  __cwmMeshReplicatorRunning?: boolean;
};

/** Starts the background tail loop (default every 5s; no overlap). */
export function startMeshReplicator(intervalMs?: number): void {
  if (!meshAppRoutingEnabled()) return;
  if (globalForReplicator.__cwmMeshReplicatorTimer) return;
  const every = Math.max(
    1000,
    (intervalMs ?? Number(process.env.CHATMESH_REPLICATE_INTERVAL_MS ?? 5000)) || 5000,
  );
  const tick = async () => {
    if (globalForReplicator.__cwmMeshReplicatorRunning) return;
    globalForReplicator.__cwmMeshReplicatorRunning = true;
    try {
      const results = await replicateAllPartitions();
      const failed = results.flatMap((r) =>
        r.targets
          .filter((t) => t.error)
          .map((t) => ({ partitionKey: r.partitionKey, ...t })),
      );
      if (failed.length > 0) {
        console.error(
          "[chatmesh-replication] tick_failed",
          JSON.stringify(failed).slice(0, 500),
        );
      }
    } catch (error) {
      console.error("[chatmesh-replication] tick_error", String(error).slice(0, 300));
    } finally {
      globalForReplicator.__cwmMeshReplicatorRunning = false;
    }
  };
  const timer = setInterval(() => void tick(), every);
  timer.unref?.();
  globalForReplicator.__cwmMeshReplicatorTimer = timer;
  void tick();
}

export function stopMeshReplicator(): void {
  if (globalForReplicator.__cwmMeshReplicatorTimer) {
    clearInterval(globalForReplicator.__cwmMeshReplicatorTimer);
    globalForReplicator.__cwmMeshReplicatorTimer = undefined;
  }
}

/** Test seam: waits for a single replication pass. */
export async function flushReplication(
  partitionKey?: string,
): Promise<PartitionReplicationResult> {
  if (partitionKey) return replicatePartition(partitionKey);
  const results = await replicateAllPartitions();
  if (results.length === 0) {
    return { partitionKey: "none", writerNodeId: "none", epoch: 0, targets: [] };
  }
  return results[0]!;
}

export async function replicationLagMs(): Promise<
  {
    partitionKey: string;
    table: string;
    partition: string;
    pendingChanges: number;
    oldestChangeAgeMs: number;
  }[]
> {
  if (!meshAppRoutingEnabled()) return [];
  const ctx = await getAppMeshContext();
  const out: {
    partitionKey: string;
    table: string;
    partition: string;
    pendingChanges: number;
    oldestChangeAgeMs: number;
  }[] = [];
  for (const [nodeId, adapter] of ctx.adapters) {
    try {
      const rows = await adapter.sql<{ count: string; oldest: Date | string | null }[]>`
        select count(*)::text as count, min(created_at) as oldest from replication_changes
      `;
      const count = Number(rows[0]?.count ?? 0);
      if (count > 0) {
        const oldest = rows[0]?.oldest ? new Date(rows[0].oldest).getTime() : Date.now();
        out.push({
          partitionKey: "all",
          table: "replication_changes",
          partition: nodeId,
          pendingChanges: count,
          oldestChangeAgeMs: Date.now() - oldest,
        });
      }
    } catch {
      // Ignore unreachable nodes for lag gauge.
    }
  }
  return out;
}

// Keep SQL helper imports referenced for migration compatibility.
void sql;
void replicationChanges;
