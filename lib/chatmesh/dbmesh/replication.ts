import { and, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/db";
import {
  databasePlacements,
  partitionRecoveryPolicies,
  partitionReplicationState,
  partitionTransfers,
  providerNodes,
  replicationSchedule,
  replicationTargetPolicies,
} from "@/lib/db/schema";
import { getAppMeshContext, meshAppRoutingEnabled } from "./app-router";
import type { DatabaseNodeAdapter } from "./adapters";
import { quoteIdent } from "./adapters";
import {
  cleanupPartitionStaging,
  promoteStagedPartition,
  stagePartitionSnapshot,
  verifyStagedPartition,
} from "./partition-transfer";

/**
 * Recoverable asynchronous replication for DatabaseMesh partitions.
 *
 * Correctness model (B75):
 * - Every routed writer transaction writes row changes to replication_changes
 *   with its transaction xid (`pg_current_xact_id()`).
 * - A change is eligible only when its xid is below the writer's current
 *   snapshot xmin. A delayed transaction whose bigserial id was allocated
 *   earlier stays invisible and blocks later xids; sequence allocation order
 *   can never skip it.
 * - Changes apply in id order on the target. The target keeps its own durable
 *   checkpoint and advances it in the same transaction as the applied rows.
 *   Stale epochs/batches are rejected; replay is idempotent.
 *
 * Quota model (B74/B82/B88):
 * - The writer capture trigger registers durable work in replication_work in
 *   the same writer transaction. Idle partitions have no work row.
 * - Normal wakeups are event-driven after a committed write; no unconditional
 *   polling interval is started by the app. The daily sweep/CLI is bounded
 *   recovery.
 * - Per-target failures use a durable exponential backoff/circuit schedule.
 * - Per-node policies choose which nodes are row replication targets.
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

export type ReplicationChange = {
  id: number;
  /** Transaction xid8 as integer. Changes apply in (xid, id) order (B89). */
  xid?: number;
  tableName: string;
  op: string;
  rowData: Record<string, unknown> | null;
  oldData: Record<string, unknown> | null;
};

/** Composite transactional cursor: xid first, change id inside the transaction. */
type ReplicationCursor = { xid: number; id: number };

function changeXid(change: { xid?: number }): number {
  return Number.isFinite(change.xid) ? Number(change.xid) : 0;
}

function compareCursor(a: ReplicationCursor, b: ReplicationCursor): number {
  if (a.xid !== b.xid) return a.xid < b.xid ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export type ApplyReplicationOptions = {
  partitionKey: string;
  sourceNodeId: string;
  sourceEpoch: number;
  lockKey?: string;
};

export type ApplyReplicationResult = {
  applied: number;
  checkpoint: number;
  checkpointXid?: number;
  staleBatch: boolean;
};

/**
 * Applies a batch transactionally on the target and advances the target-side
 * durable checkpoint in the same transaction. Rejects an older epoch and skips
 * batches already covered by the checkpoint (idempotent replay).
 */
export async function applyReplicationChanges(
  target: DatabaseNodeAdapter,
  changes: ReplicationChange[],
  options: ApplyReplicationOptions,
): Promise<ApplyReplicationResult> {
  const lockKey = options.lockKey ?? options.partitionKey;
  return target.sql.begin(async (tx) => {
    await tx`select set_config('chatmesh.replication_apply', '1', true)`;
    await tx`select pg_advisory_xact_lock(hashtextextended(${`chatmesh_replication:${lockKey}`}, 0))`;

    // B77: delayed batches from an old writer are rejected after promotion.
    // The promoted target owns a higher writer_fences epoch; a batch carrying
    // an older source epoch can never apply or advance the checkpoint.
    const fenceRows = await tx<{ active_epoch: string; fencing_token: string | null }[]>`
      select active_epoch::text as active_epoch, fencing_token
        from writer_fences
       where partition_key = ${options.partitionKey}
    `;
    if (fenceRows[0] && Number(fenceRows[0].active_epoch) > options.sourceEpoch) {
      throw new Error(
        `replication_stale_epoch: partition=${options.partitionKey} fence=${fenceRows[0].active_epoch} batch=${options.sourceEpoch}`,
      );
    }

    const checkpointRows = await tx<
      { source_epoch: string; last_change_id: string; last_change_xid: string }[]
    >`
      select source_epoch::text as source_epoch,
             last_change_id::text as last_change_id,
             last_change_xid::text as last_change_xid
        from replication_target_checkpoints
       where partition_key = ${options.partitionKey}
         and source_node_id = ${options.sourceNodeId}::uuid
       for update
    `;
    const existing = checkpointRows[0];
    const storedEpoch = existing ? Number(existing.source_epoch) : 0;
    const storedCursor: ReplicationCursor = existing
      ? {
          xid: Number(existing.last_change_xid ?? 0),
          id: Number(existing.last_change_id ?? 0),
        }
      : { xid: 0, id: 0 };
    if (storedEpoch > options.sourceEpoch) {
      throw new Error(
        `replication_stale_epoch: partition=${options.partitionKey} stored=${storedEpoch} batch=${options.sourceEpoch}`,
      );
    }
    const sameEpoch = storedEpoch === options.sourceEpoch;
    let cursor: ReplicationCursor = sameEpoch ? { ...storedCursor } : { xid: 0, id: 0 };
    // B89: order by transaction id first, then change id inside the transaction.
    const sorted = [...changes].sort(
      (a, b) => changeXid(a) - changeXid(b) || a.id - b.id,
    );
    const batchMax: ReplicationCursor =
      sorted.length > 0
        ? {
            xid: changeXid(sorted[sorted.length - 1]!),
            id: sorted[sorted.length - 1]!.id,
          }
        : { ...cursor };
    if (sameEpoch && sorted.length > 0 && compareCursor(batchMax, cursor) <= 0) {
      return {
        applied: 0,
        checkpoint: cursor.id,
        checkpointXid: cursor.xid,
        staleBatch: true,
      };
    }
    const isAhead = (change: ReplicationChange): boolean =>
      !sameEpoch || compareCursor({ xid: changeXid(change), id: change.id }, cursor) > 0;
    let applied = 0;
    const skipped: string[] = [];
    for (const change of sorted) {
      if (!isAhead(change)) continue;
      const pk = PK_COLUMNS[change.tableName];
      if (!pk) {
        skipped.push(change.tableName);
        if (compareCursor({ xid: changeXid(change), id: change.id }, cursor) > 0) {
          cursor = { xid: changeXid(change), id: change.id };
        }
        continue;
      }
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
        cursor = { xid: changeXid(change), id: change.id };
        continue;
      }
      const data = change.rowData;
      if (!data) continue;
      // Outbox rows are disposable, content-free realtime hints. A target may
      // already hold a pending hint (leased/coalesced) for the same recipient
      // from another partition, which collides with the partial unique index
      // outbox_events_pending_dedupe_unique. The incoming canonical hint
      // supersedes that pending hint; publish the old one instead of failing
      // the whole partition batch. Canonical messages/events stay fail-closed.
      if (
        change.tableName === "outbox_events" &&
        data.status === "pending" &&
        typeof data.dedupe_key === "string" &&
        data.dedupe_key.length > 0
      ) {
        await tx.unsafe(
          `update outbox_events
              set status = 'published', published_at = now(),
                  last_error = 'superseded_by_replication'
            where dedupe_key = $1 and status = 'pending' and id <> $2::uuid`,
          [data.dedupe_key, String(data.id)],
        );
      }
      const columns = Object.keys(data);
      const nonPk = columns.filter((col) => !pk.includes(col));
      const updates = nonPk
        .map((col) => `${pgLiteral(col)} = excluded.${pgLiteral(col)}`)
        .join(", ");
      const conflict = updates
        ? `on conflict (${pkCols}) do update set ${updates}`
        : `on conflict (${pkCols}) do nothing`;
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
      cursor = { xid: changeXid(change), id: change.id };
    }
    // A batch can only advance to its last (xid, id) pair after every earlier
    // pair in the batch was either applied or intentionally skipped. Because
    // eligibility is restricted to finished transactions below snapshot xmin,
    // no uncommitted transaction can hold an earlier xid than this cursor.
    if (sorted.length > 0 && compareCursor(batchMax, cursor) > 0) {
      cursor = batchMax;
    }
    const nextEpoch = Math.max(storedEpoch, options.sourceEpoch);
    await tx`
      insert into replication_target_checkpoints
        (partition_key, source_node_id, source_epoch, last_change_xid, last_change_id, updated_at)
      values (
        ${options.partitionKey}, ${options.sourceNodeId}::uuid,
        ${nextEpoch}::bigint, ${cursor.xid}::bigint, ${cursor.id}::bigint, now()
      )
      on conflict (partition_key, source_node_id) do update set
        source_epoch = excluded.source_epoch,
        last_change_xid = excluded.last_change_xid,
        last_change_id = excluded.last_change_id,
        updated_at = now()
    `;
    return {
      applied,
      checkpoint: cursor.id,
      checkpointXid: cursor.xid,
      staleBatch: false,
    };
  });
}

type EligibleChangeRow = {
  id: string;
  xact_id: string;
  table_name: string;
  op: string;
  row_data: Record<string, unknown> | null;
  old_data: Record<string, unknown> | null;
};

async function readEligibleChanges(
  writer: DatabaseNodeAdapter,
  partitionKey: string,
  epoch: number,
  cursor: ReplicationCursor,
  limit: number,
): Promise<ReplicationChange[]> {
  const rows = await writer.sql<EligibleChangeRow[]>`
    with snap as (select pg_snapshot_xmin(pg_current_snapshot()) as xmin)
    select rc.id::text as id,
           coalesce(rc.xact_id::text::bigint, 0)::text as xact_id,
           rc.table_name, rc.op, rc.row_data, rc.old_data
      from replication_changes rc, snap
     where rc.partition_key = ${partitionKey}
       -- Replay unacknowledged changes from earlier epochs on this same writer
       -- node (rollback/epoch bump) as well as the current epoch.
       and rc.epoch <= ${epoch}::bigint
       and (
         coalesce(rc.xact_id::text::bigint, 0) > ${cursor.xid}::bigint
         or (coalesce(rc.xact_id::text::bigint, 0) = ${cursor.xid}::bigint
             and rc.id > ${cursor.id}::bigint)
       )
       and (rc.xact_id is null or rc.xact_id < snap.xmin)
     order by coalesce(rc.xact_id::text::bigint, 0) asc, rc.id asc
     limit ${limit}
  `;
  return rows.map((c) => ({
    id: Number(c.id),
    xid: Number(c.xact_id ?? 0),
    tableName: c.table_name,
    op: c.op,
    rowData: c.row_data,
    oldData: c.old_data,
  }));
}

async function pendingChangeStats(
  writer: DatabaseNodeAdapter,
  partitionKey: string,
  epoch: number,
  cursor: ReplicationCursor,
): Promise<{
  totalPending: number;
  eligiblePending: number;
  oldestEligibleAgeMs: number;
}> {
  const rows = await writer.sql<
    {
      total: string;
      eligible: string;
      oldest: Date | string | null;
    }[]
  >`
    with snap as (select pg_snapshot_xmin(pg_current_snapshot()) as xmin)
    select count(*)::text as total,
           count(*) filter (
             where rc.xact_id is null or rc.xact_id < snap.xmin
           )::text as eligible,
           min(rc.created_at) filter (
             where rc.xact_id is null or rc.xact_id < snap.xmin
           ) as oldest
      from replication_changes rc, snap
     where rc.partition_key = ${partitionKey}
       and rc.epoch <= ${epoch}::bigint
       and (
         coalesce(rc.xact_id::text::bigint, 0) > ${cursor.xid}::bigint
         or (coalesce(rc.xact_id::text::bigint, 0) = ${cursor.xid}::bigint
             and rc.id > ${cursor.id}::bigint)
       )
  `;
  const row = rows[0];
  const oldest = row?.oldest ? new Date(row.oldest).getTime() : null;
  return {
    totalPending: Number(row?.total ?? 0),
    eligiblePending: Number(row?.eligible ?? 0),
    oldestEligibleAgeMs: oldest ? Math.max(0, Date.now() - oldest) : 0,
  };
}

type TargetPolicy = {
  nodeId: string;
  enabled: boolean;
  required: boolean;
  mode: string;
  maxLagMs: number;
  priority: number;
};

const MODE_ROW_STANDBY = "standby";

export type RecoveryCandidate = {
  nodeId: string;
  kind?: string;
  priority?: number;
  weight?: number;
  eligible?: boolean;
};

export type PartitionRecoveryPolicyRow = {
  primaryTargetNodeId?: string | null;
  recoveryMode?: string;
  recoveryTargetCount?: number;
};

/**
 * B91: explicit recovery target designation. By default at most ONE
 * designated recovery target is required per partition. An authoritative cloud
 * database (Neon) stays the normal writer and is not the preferred recovery
 * target. NOVA-assisted recovery and offsite recovery are separate modes and
 * never required for normal cloud operation. Explicit per-node policy rows can
 * override any node.
 */
export function designateRecoveryTargets(input: {
  candidates: RecoveryCandidate[];
  partitionPolicy?: PartitionRecoveryPolicyRow | null;
  nodePolicies?: Map<string, TargetPolicy>;
}): Map<string, TargetPolicy> {
  const map = new Map<string, TargetPolicy>();
  for (const candidate of input.candidates) {
    map.set(candidate.nodeId, {
      nodeId: candidate.nodeId,
      enabled: false,
      required: false,
      mode: "none",
      maxLagMs: 300_000,
      priority: 100,
    });
  }
  const policy = input.partitionPolicy ?? {};
  const mode = policy.recoveryMode ?? MODE_ROW_STANDBY;
  const count = Math.max(0, Math.min(2, Number(policy.recoveryTargetCount ?? 1) || 0));
  if (mode === MODE_ROW_STANDBY && count > 0) {
    const eligible = input.candidates
      .filter((candidate) => candidate.eligible !== false)
      .sort((a, b) => {
        const aNeon = (a.kind ?? "").toLowerCase().includes("neon") ? 1 : 0;
        const bNeon = (b.kind ?? "").toLowerCase().includes("neon") ? 1 : 0;
        if (aNeon !== bNeon) return aNeon - bNeon;
        const priorityDiff = (b.priority ?? 0) - (a.priority ?? 0);
        if (priorityDiff !== 0) return priorityDiff;
        return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
      });
    const selected: RecoveryCandidate[] = [];
    const explicitPrimary = policy.primaryTargetNodeId;
    if (explicitPrimary) {
      const found = eligible.find((candidate) => candidate.nodeId === explicitPrimary);
      if (found) selected.push(found);
    }
    for (const candidate of eligible) {
      if (selected.length >= count) break;
      if (selected.some((item) => item.nodeId === candidate.nodeId)) continue;
      selected.push(candidate);
    }
    for (const candidate of selected) {
      map.set(candidate.nodeId, {
        nodeId: candidate.nodeId,
        enabled: true,
        required: true,
        mode: MODE_ROW_STANDBY,
        maxLagMs: 300_000,
        priority: 100,
      });
    }
  }
  for (const override of input.nodePolicies?.values() ?? []) {
    if (map.has(override.nodeId)) map.set(override.nodeId, override);
  }
  return map;
}

async function loadTargetPolicies(
  control: ReturnType<typeof getDb>,
  partitionKey: string,
  targets: string[],
): Promise<Map<string, TargetPolicy>> {
  if (targets.length === 0) return new Map();
  const candidates: RecoveryCandidate[] = targets.map((nodeId) => ({
    nodeId,
    eligible: true,
    priority: 100,
  }));
  let partitionPolicy: PartitionRecoveryPolicyRow | null = null;
  const nodePolicies = new Map<string, TargetPolicy>();
  try {
    const nodes = await control
      .select()
      .from(providerNodes)
      .where(inArray(providerNodes.id, targets));
    const byId = new Map(nodes.map((node) => [node.id, node]));
    for (const candidate of candidates) {
      const node = byId.get(candidate.nodeId);
      if (!node) {
        candidate.eligible = false;
        continue;
      }
      const config = (node.config ?? {}) as Record<string, unknown>;
      candidate.kind = node.kind;
      candidate.priority = node.priority ?? 100;
      candidate.weight = Number(config.weight ?? config.placementWeight ?? 1);
      candidate.eligible =
        node.ownerApproved === true &&
        ["healthy", "warning"].includes(node.state) &&
        Array.isArray(node.roles) &&
        node.roles.includes("chat-store") &&
        config.placementEligible !== false &&
        config.quotaExhausted !== true;
    }
  } catch {
    // Registry metadata unavailable: keep deterministic id-based selection.
  }
  try {
    const rows = await control
      .select()
      .from(partitionRecoveryPolicies)
      .where(eq(partitionRecoveryPolicies.partitionKey, partitionKey))
      .limit(1);
    if (rows[0]) {
      partitionPolicy = {
        primaryTargetNodeId: rows[0].primaryTargetNodeId,
        recoveryMode: rows[0].recoveryMode,
        recoveryTargetCount: rows[0].recoveryTargetCount,
      };
    }
  } catch {
    // Policy table may not exist during migration rollout.
  }
  try {
    const rows = await control
      .select()
      .from(replicationTargetPolicies)
      .where(inArray(replicationTargetPolicies.nodeId, targets));
    for (const row of rows) {
      nodePolicies.set(row.nodeId, {
        nodeId: row.nodeId,
        enabled: row.enabled,
        required: row.required,
        mode: row.mode,
        maxLagMs: row.maxLagMs,
        priority: row.priority,
      });
    }
  } catch {
    // Policy table may not exist during migration rollout; defaults apply.
  }
  return designateRecoveryTargets({ candidates, partitionPolicy, nodePolicies });
}

const BACKOFF_BASE_MS = Math.max(
  10,
  Number(process.env.CHATMESH_REPLICATE_BACKOFF_BASE_MS ?? 5_000) || 5_000,
);
const BACKOFF_MAX_MS = Math.max(
  BACKOFF_BASE_MS,
  Number(process.env.CHATMESH_REPLICATE_BACKOFF_MAX_MS ?? 900_000) || 900_000,
);
const BACKOFF_MAX_ATTEMPTS = Math.max(
  1,
  Number(process.env.CHATMESH_REPLICATE_MAX_ATTEMPTS ?? 8) || 8,
);

function backoffDelayMs(attempts: number): number {
  const raw = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
  const jitter = 0.85 + ((attempts * 37) % 31) / 100;
  return Math.round(raw * jitter);
}

async function scheduleDeferred(
  control: ReturnType<typeof getDb>,
  partitionKey: string,
  targetNodeId: string,
): Promise<boolean> {
  try {
    const [row] = await control
      .select({
        state: replicationSchedule.state,
        nextAttemptAt: replicationSchedule.nextAttemptAt,
      })
      .from(replicationSchedule)
      .where(
        and(
          eq(replicationSchedule.partitionKey, partitionKey),
          eq(replicationSchedule.targetNodeId, targetNodeId),
        ),
      )
      .limit(1);
    if (!row) return false;
    if (
      ["backoff", "paused"].includes(row.state) &&
      new Date(row.nextAttemptAt).getTime() > Date.now()
    ) {
      return true;
    }
  } catch {
    // Missing schedule table falls through (no backoff yet).
  }
  return false;
}

async function recordTargetSuccess(
  control: ReturnType<typeof getDb>,
  partitionKey: string,
  targetNodeId: string,
): Promise<void> {
  await control
    .insert(replicationSchedule)
    .values({
      partitionKey,
      targetNodeId,
      attempts: 0,
      state: "idle",
      nextAttemptAt: new Date(),
      lastError: null,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [replicationSchedule.partitionKey, replicationSchedule.targetNodeId],
      set: {
        attempts: 0,
        state: "idle",
        nextAttemptAt: new Date(),
        lastError: null,
        updatedAt: new Date(),
      },
    })
    .catch(() => undefined);
}

async function recordTargetFailure(
  control: ReturnType<typeof getDb>,
  partitionKey: string,
  targetNodeId: string,
  error: string,
): Promise<{ attempts: number; state: string; nextAttemptAt: Date }> {
  let previous = 0;
  try {
    const [row] = await control
      .select({ attempts: replicationSchedule.attempts })
      .from(replicationSchedule)
      .where(
        and(
          eq(replicationSchedule.partitionKey, partitionKey),
          eq(replicationSchedule.targetNodeId, targetNodeId),
        ),
      )
      .limit(1);
    previous = Number(row?.attempts ?? 0);
  } catch {
    previous = 0;
  }
  const attempts = previous + 1;
  const state = attempts >= BACKOFF_MAX_ATTEMPTS ? "paused" : "backoff";
  const nextAttemptAt = new Date(Date.now() + backoffDelayMs(attempts));
  await control
    .insert(replicationSchedule)
    .values({
      partitionKey,
      targetNodeId,
      attempts,
      state,
      nextAttemptAt,
      lastError: error.slice(0, 500),
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [replicationSchedule.partitionKey, replicationSchedule.targetNodeId],
      set: {
        attempts,
        state,
        nextAttemptAt,
        lastError: error.slice(0, 500),
        updatedAt: new Date(),
      },
    })
    .catch(() => undefined);
  return { attempts, state, nextAttemptAt };
}

async function readTargetCheckpoint(
  target: DatabaseNodeAdapter,
  partitionKey: string,
  sourceNodeId: string,
): Promise<{
  sourceEpoch: number;
  lastChangeId: number;
  lastChangeXid: number;
  updatedAt: Date;
} | null> {
  const rows = await target.sql<
    {
      source_epoch: string;
      last_change_id: string;
      last_change_xid: string;
      updated_at: Date | string;
    }[]
  >`
    select source_epoch::text as source_epoch,
           last_change_id::text as last_change_id,
           last_change_xid::text as last_change_xid,
           updated_at
      from replication_target_checkpoints
     where partition_key = ${partitionKey}
       and source_node_id = ${sourceNodeId}::uuid
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    sourceEpoch: Number(row.source_epoch),
    lastChangeId: Number(row.last_change_id),
    lastChangeXid: Number(row.last_change_xid ?? 0),
    updatedAt: new Date(row.updated_at),
  };
}

/** Lexicographic minimum of required-target acknowledgement cursors. */
function minCursor(
  current: ReplicationCursor | null,
  next: ReplicationCursor,
): ReplicationCursor {
  if (!current) return next;
  return compareCursor(next, current) < 0 ? next : current;
}

export type PartitionReplicationResult = {
  partitionKey: string;
  writerNodeId: string;
  epoch: number;
  targets: {
    targetNodeId: string;
    applied: number;
    cursor: number;
    checkpointEpoch?: number | null;
    caughtUp?: boolean;
    pending?: number;
    deferred?: boolean;
    error?: string;
    backoff?: { attempts: number; state: string; nextAttemptAt: string };
  }[];
  caughtUp?: boolean;
  pending?: number;
};

const inFlightReplications = new Map<string, Promise<PartitionReplicationResult>>();

export type ReplicatePartitionOptions = {
  trigger?: string;
  force?: boolean;
  maxBatches?: number;
  /** Internal failover drain while placement is claimed as fencing. */
  allowFenced?: boolean;
};

/** Tails eligible changes from the current writer to configured standby targets. */
export function replicatePartition(
  partitionKey: string,
  options: ReplicatePartitionOptions = {},
): Promise<PartitionReplicationResult> {
  const existing = inFlightReplications.get(partitionKey);
  if (existing && !options.force) return existing;
  const promise = replicatePartitionInner(partitionKey, options).finally(() => {
    inFlightReplications.delete(partitionKey);
  });
  inFlightReplications.set(partitionKey, promise);
  return promise;
}

async function replicatePartitionInner(
  partitionKey: string,
  options: ReplicatePartitionOptions,
): Promise<PartitionReplicationResult> {
  const ctx = await getAppMeshContext();
  const control = getDb();
  const [placement] = await control
    .select()
    .from(databasePlacements)
    .where(eq(databasePlacements.partitionKey, partitionKey))
    .limit(1);
  if (!placement || !placement.writerNodeId) {
    throw new Error(`replication_unknown_partition:${partitionKey}`);
  }
  if (
    placement.migrationState !== "steady" &&
    !(options.allowFenced && placement.migrationState === "fencing")
  ) {
    return {
      partitionKey,
      writerNodeId: placement.writerNodeId,
      epoch: Number(placement.ownershipEpoch),
      targets: [],
      caughtUp: false,
      pending: 0,
    };
  }
  const writer = ctx.adapters.get(placement.writerNodeId);
  if (!writer) throw new Error(`replication_unknown_writer:${placement.writerNodeId}`);
  const epoch = Number(placement.ownershipEpoch);

  const candidateTargets = [...ctx.adapters.keys()].filter((id) => id !== writer.id);
  const policies = await loadTargetPolicies(control, partitionKey, candidateTargets);
  const targets: PartitionReplicationResult["targets"] = [];
  let allRequiredCaughtUp = true;
  let anyRequired = false;
  let anyAttestedTarget = false;
  let maxPending = 0;
  let minAckCursor: ReplicationCursor | null = null;
  const ackByTarget = new Map<string, ReplicationCursor>();

  for (const [targetNodeId, target] of ctx.adapters) {
    if (targetNodeId === writer.id) continue;
    const policy = policies.get(targetNodeId);
    if (!policy || !policy.enabled || policy.mode !== MODE_ROW_STANDBY) continue;
    if (policy.required) anyRequired = true;
    if (!options.force && (await scheduleDeferred(control, partitionKey, targetNodeId))) {
      targets.push({
        targetNodeId,
        applied: 0,
        cursor: -1,
        deferred: true,
        error: "backoff_active",
      });
      if (policy.required) allRequiredCaughtUp = false;
      continue;
    }
    try {
      // Reset cursor whenever the authoritative writer or epoch changes.
      let checkpoint = await readTargetCheckpoint(target, partitionKey, writer.id);
      let cursor: ReplicationCursor =
        checkpoint && checkpoint.sourceEpoch === epoch
          ? { xid: checkpoint.lastChangeXid, id: checkpoint.lastChangeId }
          : { xid: 0, id: 0 };
      let appliedTotal = 0;
      const maxBatches = Math.max(1, Math.min(50, options.maxBatches ?? 10));
      for (let batchNo = 0; batchNo < maxBatches; batchNo += 1) {
        const changes = await readEligibleChanges(
          writer,
          partitionKey,
          epoch,
          cursor,
          500,
        );
        if (changes.length === 0) break;
        const result = await applyReplicationChanges(target, changes, {
          partitionKey,
          sourceNodeId: writer.id,
          sourceEpoch: epoch,
          lockKey: partitionKey,
        });
        appliedTotal += result.applied;
        cursor = {
          xid: result.checkpointXid ?? cursor.xid,
          id: Math.max(cursor.id, result.checkpoint),
        };
        if (result.staleBatch) break;
        if (changes.length < 500) break;
      }
      checkpoint = await readTargetCheckpoint(target, partitionKey, writer.id);
      if (checkpoint && checkpoint.sourceEpoch === epoch) {
        cursor = { xid: checkpoint.lastChangeXid, id: checkpoint.lastChangeId };
      }
      const checkpointEpoch = checkpoint?.sourceEpoch ?? null;
      const epochAttested = checkpointEpoch === epoch;
      if (epochAttested) anyAttestedTarget = true;
      const stats = await pendingChangeStats(writer, partitionKey, epoch, cursor);
      // A standby with no changes to apply still has no proof that its data is
      // at the active writer epoch. Only a verified reverse baseline/checkpoint
      // or replicated epoch changes can attest the new ownership epoch. Never
      // advance checkpoint metadata without that proof.
      const targetCaughtUp = stats.totalPending === 0 && epochAttested;
      maxPending = Math.max(maxPending, stats.eligiblePending);
      if (!targetCaughtUp) allRequiredCaughtUp = false;
      if (policy.required) {
        minAckCursor = minCursor(minAckCursor, cursor);
        ackByTarget.set(targetNodeId, cursor);
      }
      await recordTargetSuccess(control, partitionKey, targetNodeId);
      await control
        .insert(partitionReplicationState)
        .values({
          partitionKey,
          targetNodeId,
          writerNodeId: writer.id,
          writerEpoch: epoch,
          lastChangeXid: cursor.xid,
          lastChangeId: cursor.id,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [
            partitionReplicationState.partitionKey,
            partitionReplicationState.targetNodeId,
          ],
          set: {
            writerNodeId: writer.id,
            writerEpoch: epoch,
            lastChangeXid: cursor.xid,
            lastChangeId: cursor.id,
            updatedAt: new Date(),
          },
        })
        .catch(() => undefined);
      targets.push({
        targetNodeId,
        applied: appliedTotal,
        cursor: cursor.id,
        checkpointEpoch,
        caughtUp: targetCaughtUp,
        pending: stats.eligiblePending,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message.slice(0, 300) : String(error);
      const backoff = await recordTargetFailure(
        control,
        partitionKey,
        targetNodeId,
        message,
      );
      targets.push({
        targetNodeId,
        applied: 0,
        cursor: -1,
        error: message,
        backoff: {
          attempts: backoff.attempts,
          state: backoff.state,
          nextAttemptAt: backoff.nextAttemptAt.toISOString(),
        },
      });
      if (policy.required) allRequiredCaughtUp = false;
    }
  }

  // Backlog-aware caught-up status: never claim caught_up while any visible
  // or uncommitted change row for this partition/epoch remains ahead of the
  // required targets' durable checkpoints.
  const writerStats = await pendingChangeStats(
    writer,
    partitionKey,
    epoch,
    minAckCursor ?? { xid: 0, id: 0 },
  );
  const caughtUp =
    anyRequired &&
    allRequiredCaughtUp &&
    writerStats.totalPending === 0 &&
    !targets.some((t) => t.error);

  if (caughtUp) {
    await control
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
      )
      .catch(() => undefined);
    // Acknowledge durable work only after every required target has durably
    // advanced at or beyond the work row's last change id. Work rows are
    // per committed transaction, so delete only fully acknowledged ones.
    try {
      const ack = minAckCursor;
      if (ack && (ack.xid > 0 || ack.id > 0)) {
        await writer.sql`
          delete from replication_work
           where partition_key = ${partitionKey}
             and epoch <= ${epoch}::bigint
             and xact_id < pg_snapshot_xmin(pg_current_snapshot())
             and (
               epoch < ${epoch}::bigint
               or coalesce(xact_id::text::bigint, 0) < ${ack.xid}::bigint
               or (coalesce(xact_id::text::bigint, 0) = ${ack.xid}::bigint
                   and coalesce(last_change_id, 0) <= ${ack.id}::bigint)
             )
        `;
      }
    } catch {
      // Work table may not exist on very old node; ignore.
    }
  } else if (
    targets.some((t) => t.error) ||
    maxPending > 0 ||
    writerStats.totalPending > 0 ||
    (anyRequired && !anyAttestedTarget && targets.length > 0)
  ) {
    await control
      .update(databasePlacements)
      .set({
        replicationState: targets.some((t) => t.error) ? "failed" : "streaming",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(databasePlacements.partitionKey, partitionKey),
          eq(databasePlacements.writerNodeId, writer.id),
          eq(databasePlacements.ownershipEpoch, epoch),
        ),
      )
      .catch(() => undefined);
  }

  return {
    partitionKey,
    writerNodeId: writer.id,
    epoch,
    targets,
    caughtUp,
    pending: Math.max(maxPending, writerStats.eligiblePending),
  };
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
        caughtUp: false,
      });
    }
  }
  return results;
}

/**
 * B74 durable recovery sweep. Reads durable work rows on writers (bounded) and
 * due backoff schedules; does not poll when there is no work. Designed for the
 * daily maintenance cron or an operator CLI, not a tight in-process timer.
 */
export async function sweepReplicationWork(limit = 100): Promise<{
  partitions: string[];
  results: PartitionReplicationResult[];
}> {
  if (!meshAppRoutingEnabled()) return { partitions: [], results: [] };
  const control = getDb();
  const ctx = await getAppMeshContext();
  const partitions = new Set<string>();
  for (const adapter of ctx.adapters.values()) {
    try {
      const rows = await adapter.sql<{ partition_key: string }[]>`
        select partition_key from replication_work
         group by partition_key order by min(updated_at) asc limit ${limit}
      `;
      for (const row of rows) partitions.add(row.partition_key);
    } catch {
      // Unreachable node: its work rows remain durable for the next sweep.
    }
  }
  try {
    const due = await control
      .select({ partitionKey: replicationSchedule.partitionKey })
      .from(replicationSchedule)
      .where(
        and(
          inArray(replicationSchedule.state, ["backoff", "paused"]),
          sql`${replicationSchedule.nextAttemptAt} <= now()`,
        ),
      )
      .limit(limit);
    for (const row of due) partitions.add(row.partitionKey);
  } catch {
    // Ignore missing schedule table.
  }
  const results: PartitionReplicationResult[] = [];
  for (const partitionKey of [...partitions].slice(0, limit)) {
    try {
      results.push(
        await replicatePartition(partitionKey, { trigger: "sweep", maxBatches: 20 }),
      );
    } catch (error) {
      results.push({
        partitionKey,
        writerNodeId: "unknown",
        epoch: 0,
        targets: [
          {
            targetNodeId: "sweep",
            applied: 0,
            cursor: -1,
            error: error instanceof Error ? error.message : String(error),
          },
        ],
        caughtUp: false,
      });
    }
  }
  return { partitions: [...partitions], results };
}

/**
 * B75 safe log retention. Deletes only change rows acknowledged by EVERY
 * required recovery target and only for finished transactions (xid below the
 * writer snapshot xmin). If any required target lacks a matching checkpoint,
 * nothing is pruned for that partition.
 */
export async function pruneReplicationLog(
  input: {
    partitionKey?: string;
    /** Force deletion even if no required targets are configured (tests only). */
    dryRun?: boolean;
  } = {},
): Promise<{
  pruned: { partitionKey: string; deleted: number }[];
  skipped: { partitionKey: string; reason: string }[];
}> {
  if (!meshAppRoutingEnabled()) return { pruned: [], skipped: [] };
  const control = getDb();
  const ctx = await getAppMeshContext();
  const placements = await control
    .select()
    .from(databasePlacements)
    .where(
      input.partitionKey
        ? eq(databasePlacements.partitionKey, input.partitionKey)
        : sql`true`,
    );
  const pruned: { partitionKey: string; deleted: number }[] = [];
  const skipped: { partitionKey: string; reason: string }[] = [];
  for (const placement of placements) {
    if (!placement.writerNodeId || placement.migrationState !== "steady") {
      skipped.push({ partitionKey: placement.partitionKey, reason: "not_steady" });
      continue;
    }
    const writer = ctx.adapters.get(placement.writerNodeId);
    if (!writer) {
      skipped.push({
        partitionKey: placement.partitionKey,
        reason: "writer_unavailable",
      });
      continue;
    }
    const epoch = Number(placement.ownershipEpoch);
    const candidateTargets = [...ctx.adapters.keys()].filter((id) => id !== writer.id);
    const policies = await loadTargetPolicies(
      control,
      placement.partitionKey,
      candidateTargets,
    );
    const required = [...policies.values()].filter(
      (p) => p.enabled && p.required && p.mode === MODE_ROW_STANDBY,
    );
    if (required.length === 0) {
      skipped.push({
        partitionKey: placement.partitionKey,
        reason: "no_required_target",
      });
      continue;
    }
    let minAck: ReplicationCursor | null = null;
    let missing = false;
    for (const policy of required) {
      const target = ctx.adapters.get(policy.nodeId);
      if (!target) {
        missing = true;
        break;
      }
      try {
        const checkpoint = await readTargetCheckpoint(
          target,
          placement.partitionKey,
          writer.id,
        );
        if (!checkpoint || checkpoint.sourceEpoch < epoch) {
          missing = true;
          break;
        }
        minAck = minCursor(minAck, {
          xid: checkpoint.lastChangeXid,
          id: checkpoint.lastChangeId,
        });
      } catch {
        missing = true;
        break;
      }
    }
    if (missing || minAck === null || (minAck.xid <= 0 && minAck.id <= 0)) {
      skipped.push({
        partitionKey: placement.partitionKey,
        reason: "targets_not_acknowledged",
      });
      continue;
    }
    if (input.dryRun) {
      pruned.push({ partitionKey: placement.partitionKey, deleted: 0 });
      continue;
    }
    try {
      const deleted = await writer.sql<{ id: string }[]>`
        with snap as (select pg_snapshot_xmin(pg_current_snapshot()) as xmin)
        delete from replication_changes rc
         using snap
         where rc.partition_key = ${placement.partitionKey}
           and rc.epoch <= ${epoch}::bigint
           and (
             coalesce(rc.xact_id::text::bigint, 0) < ${minAck.xid}::bigint
             or (coalesce(rc.xact_id::text::bigint, 0) = ${minAck.xid}::bigint
                 and rc.id <= ${minAck.id}::bigint)
           )
           and (rc.xact_id is null or rc.xact_id < snap.xmin)
        returning rc.id::text as id
      `;
      pruned.push({ partitionKey: placement.partitionKey, deleted: deleted.length });
    } catch (error) {
      skipped.push({
        partitionKey: placement.partitionKey,
        reason: error instanceof Error ? error.message.slice(0, 160) : "prune_failed",
      });
    }
  }
  return { pruned, skipped };
}

async function findMatchIdsForPartition(
  adapter: DatabaseNodeAdapter,
  partitionKey: string,
  hashFn: (conversationId: string) => string,
): Promise<string[]> {
  const rows = await adapter.sql<{ id: string }[]>`
    select id::text as id from matches order by id
  `;
  // Hash partitions can legitimately contain more than one conversation
  // (collision on the two-byte digest prefix). A baseline must include all of
  // them or the replica silently loses the other conversations.
  const matchIds = rows.map((row) => row.id).filter((id) => hashFn(id) === partitionKey);
  if (matchIds.length === 0) {
    throw new Error(`replication_partition_match_missing:${partitionKey}`);
  }
  return matchIds;
}

/**
 * B76/B77 baseline establishment. Copies ONLY the partition into the target,
 * verifies it, records a verified baseline and checkpoint, and leaves the
 * current writer unchanged. Safe failover requires this baseline.
 */
export async function establishReplicationBaseline(input: {
  partitionKey: string;
  targetNodeId?: string;
  sourceEpoch?: number;
}): Promise<{
  partitionKey: string;
  sourceNodeId: string;
  targetNodeId: string;
  transferId: string;
  rows: number;
  checksums: number;
  maxChangeId: number;
}> {
  const ctx = await getAppMeshContext();
  const control = getDb();
  const { DatabaseMesh } = await import("./mesh");
  const [placement] = await control
    .select()
    .from(databasePlacements)
    .where(eq(databasePlacements.partitionKey, input.partitionKey))
    .limit(1);
  if (!placement || !placement.writerNodeId) {
    throw new Error(`baseline_unknown_partition:${input.partitionKey}`);
  }
  if (placement.migrationState !== "steady") {
    throw new Error(`baseline_partition_not_steady:${placement.migrationState}`);
  }
  const source = ctx.adapters.get(placement.writerNodeId);
  if (!source) throw new Error(`baseline_unknown_writer:${placement.writerNodeId}`);
  const targetNodeId =
    input.targetNodeId ?? [...ctx.adapters.keys()].find((id) => id !== source.id) ?? null;
  if (!targetNodeId || targetNodeId === source.id) {
    throw new Error("baseline_no_target_node");
  }
  const target = ctx.adapters.get(targetNodeId);
  if (!target) throw new Error(`baseline_unknown_target:${targetNodeId}`);
  const matchIds = await findMatchIdsForPartition(
    source,
    input.partitionKey,
    DatabaseMesh.partitionForConversation,
  );
  const snapshot = await stagePartitionSnapshot({
    source,
    target,
    partitionKey: input.partitionKey,
    sourceEpoch: input.sourceEpoch ?? Number(placement.ownershipEpoch),
    matchId: matchIds[0]!,
    matchIds,
  });
  const checksums = await verifyStagedPartition(target, snapshot);
  const imported = await promoteStagedPartition({
    target,
    snapshot,
    recordBaselineFromNodeId: source.id,
    resetFenceToSourceEpoch: true,
  });
  await cleanupPartitionStaging(target, input.partitionKey);
  return {
    partitionKey: input.partitionKey,
    sourceNodeId: source.id,
    targetNodeId,
    transferId: snapshot.transferId,
    rows: imported.rows,
    checksums,
    maxChangeId: snapshot.maxChangeId,
  };
}

/**
 * B76/B77/B79 safe fenced failover for an unavailable source.
 *
 * Readiness gates (all required before promotion):
 * - target registered healthy/warning, reachable (ping)
 * - schema compatible (required tables and migration-0019 replication tables)
 * - target DB capacity below configured bound
 * - verified baseline snapshot exists on the target from the current source
 * - target durable replication checkpoint exists for the current writer/epoch
 * - recovery-point bound: time since last applied checkpoint <= RPO bound
 *   unless the operator explicitly sets allowDataLoss
 * - exclusive writer authority: placement CAS to fencing pauses writes first;
 *   source is fenced when reachable, otherwise failover waits out the bounded
 *   authority lease + clock skew + in-flight transaction grace before writing
 *   the target fence and switching the placement CAS.
 *
 * Asynchronous replication can still lose acknowledged writes after the last
 * replicated change. The measured bound is returned; zero loss is never
 * claimed.
 */
export async function failoverUnavailablePartition(input: {
  partitionKey: string;
  toNodeId?: string;
  actor: string;
  reason: string;
  drain?: boolean;
  allowDataLoss?: boolean;
  maxAcceptableRpoMs?: number;
}): Promise<{
  placement: { writerNodeId: string; ownershipEpoch: number };
  transferId: string;
  drained: boolean;
  rpoBoundMs: number;
  sourceFenced: boolean;
  baselineVerified: boolean;
  reverseBaseline:
    | { ok: true; status: "established"; rows: number; checksums: number }
    | { ok: false; status: "source_unreachable" | "failed"; error?: string };
  readiness: Record<string, unknown>;
}> {
  const ctx = await getAppMeshContext();
  const control = getDb();
  const placementRows = await control
    .select()
    .from(databasePlacements)
    .where(eq(databasePlacements.partitionKey, input.partitionKey))
    .limit(1);
  const placement = placementRows[0];
  if (!placement || !placement.writerNodeId) {
    throw new Error(`failover_unknown_partition:${input.partitionKey}`);
  }
  if (placement.migrationState !== "steady") {
    throw new Error(`failover_partition_not_steady:${placement.migrationState}`);
  }
  const sourceId = placement.writerNodeId;
  const targetId =
    input.toNodeId ?? [...ctx.adapters.keys()].find((id) => id !== sourceId) ?? null;
  if (!targetId || targetId === sourceId) throw new Error("failover_no_standby_node");
  const target = ctx.adapters.get(targetId);
  if (!target) throw new Error(`failover_unknown_target:${targetId}`);
  const source = ctx.adapters.get(sourceId);

  const targetFence = await target.readFenceEpoch(input.partitionKey);
  const sourceFence = source
    ? await source.readFenceEpoch(input.partitionKey).catch(() => null)
    : null;
  let newEpoch = 0;
  let newToken = "";
  let claimVersion = 0;
  let claimedAuthorityValidUntil: Date | null = null;
  let claimed = false;
  let currentVersion = placement.version;
  let currentRouteEpoch = placement.routeEpoch ?? 0;

  // 1. B90: exclusive pause-of-writes claim. Renewal bumps placement.version,
  //    so a concurrent renewal makes this CAS fail and we re-read the fresh
  //    placement. The claim atomically returns the latest authority expiration
  //    (the column is left untouched so RETURNING sees the committed value)
  //    under the row lock; renewal after this claim fails because migration
  //    state is no longer steady.
  for (let attempt = 0; attempt < 8 && !claimed; attempt += 1) {
    if (placement.migrationState !== "steady") {
      throw new Error(`failover_partition_not_steady:${placement.migrationState}`);
    }
    const token = randomUUID();
    const version = currentVersion + 1;
    const epoch =
      Math.max(
        Number(placement.ownershipEpoch),
        currentRouteEpoch,
        targetFence ?? 0,
        sourceFence ?? 0,
      ) + 1;
    const updated = await control
      .update(databasePlacements)
      .set({
        migrationState: "fencing",
        replicationState: "pending",
        fencedAt: new Date(),
        routeEpoch: epoch,
        fencingToken: token,
        version,
        updatedAt: new Date(),
        notes: `Failover claimed ${sourceId} -> ${targetId} at epoch ${epoch}: ${input.reason}`,
      })
      .where(
        and(
          eq(databasePlacements.partitionKey, input.partitionKey),
          eq(databasePlacements.version, currentVersion),
          eq(databasePlacements.writerNodeId, sourceId),
          eq(databasePlacements.migrationState, "steady"),
        ),
      )
      .returning({
        id: databasePlacements.id,
        authorityValidUntil: databasePlacements.authorityValidUntil,
      });
    if (updated.length > 0) {
      newEpoch = epoch;
      newToken = token;
      claimVersion = version;
      claimedAuthorityValidUntil = updated[0]!.authorityValidUntil
        ? new Date(updated[0]!.authorityValidUntil!)
        : null;
      claimed = true;
      break;
    }
    const fresh = await ctx.mesh.getPlacement(input.partitionKey);
    if (!fresh) throw new Error(`failover_unknown_partition:${input.partitionKey}`);
    if (fresh.migrationState !== "steady") {
      throw new Error(`failover_partition_not_steady:${fresh.migrationState}`);
    }
    if (
      fresh.writerNodeId !== sourceId ||
      fresh.ownershipEpoch !== Number(placement.ownershipEpoch)
    ) {
      throw new Error("failover_placement_cas_failed");
    }
    currentVersion = fresh.version;
    currentRouteEpoch = fresh.routeEpoch;
  }
  if (!claimed) throw new Error("failover_placement_cas_failed");

  let step = "drain";
  let transferId = "";
  const startedAt = Date.now();
  const failed = async (message: string) => {
    await control
      .update(databasePlacements)
      .set({
        migrationState: "rollback",
        replicationState: "failed",
        updatedAt: new Date(),
        notes: `Failover failed at ${step}: ${message.slice(0, 200)}`,
      })
      .where(
        and(
          eq(databasePlacements.partitionKey, input.partitionKey),
          eq(databasePlacements.version, claimVersion),
        ),
      )
      .catch(() => undefined);
    if (transferId) {
      await control
        .update(partitionTransfers)
        .set({ state: "failed", failedStep: step, lastError: message.slice(0, 500) })
        .where(eq(partitionTransfers.id, transferId))
        .catch(() => undefined);
    }
    return new Error(`failover_failed:${step}:${message}`);
  };

  try {
    // Create the durable transfer audit row early so failures are recorded.
    const [transfer] = await control
      .insert(partitionTransfers)
      .values({
        partitionKey: input.partitionKey,
        fromNodeId: sourceId,
        toNodeId: targetId,
        fromEpoch: Number(placement.ownershipEpoch),
        toEpoch: newEpoch,
        state: "preparing",
        details: { forced: true, reason: input.reason, claimedAtEpoch: newEpoch },
      })
      .returning({ id: partitionTransfers.id });
    transferId = transfer?.id ?? "";

    // 2. Last drain attempt while writes are paused; source may be unreachable.
    let drained = false;
    if (input.drain !== false && source) {
      try {
        const drainedResult = await replicatePartition(input.partitionKey, {
          force: true,
          allowFenced: true,
        });
        drained = drainedResult.targets.every((t) => !t.error);
      } catch {
        drained = false;
      }
    }

    // 3. Enforceable fencing of the old writer. When reachable, bumping the
    //    source fence waits for in-flight transactions (FOR SHARE) and rejects
    //    all old-epoch/old-token writes. When unreachable, wait out the bounded
    //    authority lease + clock skew + in-flight grace instead.
    step = "fence_source";
    let sourceFenced = false;
    if (source) {
      try {
        // Post-fence the old source strictly above the promoted epoch with a
        // different token, so even a stale instance holding the new placement
        // epoch/token can never write to the old writer.
        await source.setFenceEpoch(
          input.partitionKey,
          newEpoch + 1,
          `${input.actor}:failover_source_fence`,
          { fencingToken: randomUUID() },
        );
        sourceFenced = true;
      } catch {
        sourceFenced = false;
      }
    }
    if (!sourceFenced) {
      const skewMs = Math.max(
        0,
        Number(process.env.CHATMESH_FAILOVER_CLOCK_SKEW_MS ?? 2_000) || 2_000,
      );
      // B90: commit-time deferred authority enforcement bounds transaction
      // lifetime by the lease itself, so the fixed in-flight grace defaults to
      // zero. It remains an explicit operator override only.
      const graceMs = Math.max(
        0,
        Number(process.env.CHATMESH_FAILOVER_INFLIGHT_GRACE_MS ?? 0) || 0,
      );
      // Use the expiration captured atomically by the claim CAS, never an
      // earlier placement read that a concurrent renewal may have extended.
      const oldValidUntil = claimedAuthorityValidUntil
        ? claimedAuthorityValidUntil.getTime()
        : 0;
      // Without a bounded authority lease on the old placement we cannot
      // prove the old writer stops accepting writes. Fail closed (writes stay
      // paused) instead of promoting on unreachability alone.
      if (!claimedAuthorityValidUntil) {
        throw new Error(
          "source_authority_unbounded:cannot fence unreachable source without authority lease",
        );
      }
      const waitUntil = oldValidUntil + skewMs + graceMs;
      const waitMs = waitUntil - Date.now();
      if (waitMs > 120_000) {
        throw new Error(`source_authority_wait_too_long:${waitMs}ms`);
      }
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }

    // 4. Readiness gates on the target.
    step = "verify_target_health";
    const pingOk = await target.ping().catch(() => false);
    if (!pingOk) throw new Error("target_unreachable");
    const [targetRegistry] = await control
      .select({ state: providerNodes.state, ownerApproved: providerNodes.ownerApproved })
      .from(providerNodes)
      .where(eq(providerNodes.id, targetId))
      .limit(1);
    if (!targetRegistry || !targetRegistry.ownerApproved) {
      throw new Error("target_not_registered_or_unapproved");
    }
    if (!["healthy", "warning"].includes(targetRegistry.state)) {
      throw new Error(`target_not_healthy:${targetRegistry.state}`);
    }

    step = "verify_schema";
    const schemaRows = await target.sql<{ table_name: string }[]>`
      select table_name from information_schema.tables
       where table_schema = 'public'
         and table_name in (
           'matches','messages','message_events','conversation_streams',
           'conversation_inbox','outbox_events','message_hides','deletion_jobs',
           'attachment_intents','mutes','blocks','users',
           'replication_baselines','replication_target_checkpoints'
         )
    `;
    const expectedTables = [
      "matches",
      "messages",
      "message_events",
      "conversation_streams",
      "conversation_inbox",
      "outbox_events",
      "message_hides",
      "deletion_jobs",
      "attachment_intents",
      "mutes",
      "blocks",
      "users",
      "replication_baselines",
      "replication_target_checkpoints",
    ];
    const present = new Set(schemaRows.map((r) => r.table_name));
    const missingTables = expectedTables.filter((table) => !present.has(table));
    if (missingTables.length > 0) {
      throw new Error(`schema_incompatible:missing=${missingTables.join(",")}`);
    }

    step = "verify_capacity";
    const capacityRows = await target.sql<{ bytes: string }[]>`
      select pg_database_size(current_database())::text as bytes
    `;
    const dbBytes = Number(capacityRows[0]?.bytes ?? 0);
    const maxBytes = Math.max(
      1024 * 1024,
      Number(process.env.CHATMESH_FAILOVER_MAX_DB_BYTES ?? 512 * 1024 * 1024) ||
        512 * 1024 * 1024,
    );
    if (dbBytes > maxBytes) {
      throw new Error(`target_capacity_exceeded:${dbBytes}>${maxBytes}`);
    }

    step = "verify_baseline";
    const baselineRows = await target.sql<
      { baseline_epoch: string; verified: boolean; tables: number }[]
    >`
      select baseline_epoch::text as baseline_epoch, verified, tables
        from replication_baselines
       where partition_key = ${input.partitionKey}
         and source_node_id = ${sourceId}::uuid
    `;
    const baseline = baselineRows[0];
    if (!baseline || !baseline.verified) {
      throw new Error("baseline_snapshot_missing_or_unverified");
    }

    step = "verify_checkpoint";
    const checkpoint = await readTargetCheckpoint(target, input.partitionKey, sourceId);
    if (!checkpoint) throw new Error("replication_checkpoint_missing");
    if (checkpoint.sourceEpoch < Number(placement.ownershipEpoch)) {
      throw new Error(
        `replication_checkpoint_stale_epoch:${checkpoint.sourceEpoch}<${placement.ownershipEpoch}`,
      );
    }
    const [mirrorState] = await control
      .select()
      .from(partitionReplicationState)
      .where(
        and(
          eq(partitionReplicationState.partitionKey, input.partitionKey),
          eq(partitionReplicationState.targetNodeId, targetId),
        ),
      )
      .limit(1);
    if (
      mirrorState &&
      mirrorState.writerNodeId === sourceId &&
      Number(mirrorState.writerEpoch) === Number(placement.ownershipEpoch) &&
      Number(mirrorState.lastChangeId) > checkpoint.lastChangeId
    ) {
      throw new Error(
        `target_checkpoint_behind_control:${checkpoint.lastChangeId}<${mirrorState.lastChangeId}`,
      );
    }
    const rpoBoundMs = Math.max(0, startedAt - checkpoint.updatedAt.getTime());
    const maxAcceptableRpoMs = Math.max(
      0,
      input.maxAcceptableRpoMs ??
        Number(process.env.CHATMESH_FAILOVER_MAX_RPO_MS ?? 300_000) ??
        300_000,
    );
    if (!input.allowDataLoss && rpoBoundMs > maxAcceptableRpoMs) {
      throw new Error(`recovery_point_unsuitable:rpoBoundMs=${rpoBoundMs}`);
    }

    // 5. Promote target fence at the new epoch with the new token. The fence
    //    CAS rejects any competing promotion that reaches the target first.
    step = "promote_target";
    await target.setFenceEpoch(input.partitionKey, newEpoch, `${input.actor}:failover`, {
      fencingToken: newToken,
      authorityValidUntil: null,
    });

    step = "promote_placement";
    const authorityLeaseMs = Math.max(
      1000,
      Number(process.env.CHATMESH_AUTHORITY_LEASE_MS ?? 15_000) || 15_000,
    );
    const updated = await control
      .update(databasePlacements)
      .set({
        writerNodeId: targetId,
        canonicalNodeId: targetId,
        ownershipEpoch: newEpoch,
        routeEpoch: newEpoch,
        migrationState: "steady",
        replicationState: "verified",
        migrationTargetNodeId: null,
        lastValidatedAt: new Date(),
        lastCheckpointAt: new Date(),
        fencedAt: new Date(),
        fencingToken: newToken,
        authorityValidUntil: new Date(Date.now() + authorityLeaseMs),
        authorityHolder: input.actor,
        failoverEligible: true,
        version: claimVersion + 1,
        updatedAt: new Date(),
        notes: `Unavailable-source failover ${sourceId} -> ${targetId} at epoch ${newEpoch}: ${input.reason}`,
      })
      .where(
        and(
          eq(databasePlacements.partitionKey, input.partitionKey),
          eq(databasePlacements.version, claimVersion),
          eq(databasePlacements.writerNodeId, sourceId),
          eq(databasePlacements.migrationState, "fencing"),
        ),
      )
      .returning({ id: databasePlacements.id });
    if (updated.length === 0) throw new Error("failover_placement_cas_failed");

    // 6. Ownership-transfer lifecycle: the old writer is now a standby, but its
    //    data and checkpoint still belong to the old epoch (and its fence was
    //    raised above the new epoch for cutover safety). A fresh verified
    //    reverse baseline from the new writer proves data + checkpoint at the
    //    active epoch, resets the standby fence for replication apply, and
    //    establishes incremental catch-up. If the old writer is unreachable,
    //    it stays unattested until an operator re-establishes the baseline; we
    //    never advance checkpoint metadata without this proof.
    let reverseBaseline:
      | { ok: true; status: "established"; rows: number; checksums: number }
      | { ok: false; status: "source_unreachable" | "failed"; error?: string };
    const oldSourceReachable = source ? await source.ping().catch(() => false) : false;
    if (!source || !oldSourceReachable) {
      reverseBaseline = { ok: false, status: "source_unreachable" };
    } else {
      try {
        const rebuilt = await establishReplicationBaseline({
          partitionKey: input.partitionKey,
          targetNodeId: sourceId,
          sourceEpoch: newEpoch,
        });
        reverseBaseline = {
          ok: true,
          status: "established",
          rows: rebuilt.rows,
          checksums: rebuilt.checksums,
        };
      } catch (error) {
        reverseBaseline = {
          ok: false,
          status: "failed",
          error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
        };
      }
    }

    await control
      .update(partitionTransfers)
      .set({
        state: "completed",
        cutoverAt: new Date(),
        completedAt: new Date(),
        details: {
          forced: true,
          reason: input.reason,
          drained,
          sourceFenced,
          rpoBoundMs,
          newEpoch,
          baselineVerified: true,
          reverseBaseline,
        },
      })
      .where(eq(partitionTransfers.id, transferId));

    return {
      placement: { writerNodeId: targetId, ownershipEpoch: newEpoch },
      transferId,
      drained,
      rpoBoundMs,
      sourceFenced,
      baselineVerified: true,
      reverseBaseline,
      readiness: {
        pingOk,
        schema: "compatible",
        dbBytes,
        maxBytes,
        baselineEpoch: Number(baseline.baseline_epoch),
        baselineTables: baseline.tables,
        checkpointChangeId: checkpoint.lastChangeId,
        checkpointAt: checkpoint.updatedAt.toISOString(),
        rpoBoundMs,
        maxAcceptableRpoMs,
        sourceFenced,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw await failed(message);
  }
}

/** Optional CLI --watch helper only. The app never starts this timer. */
export function startMeshReplicator(intervalMs?: number): void {
  if (!meshAppRoutingEnabled()) return;
  const every = Math.max(1000, intervalMs ?? 5000);
  console.warn(
    `[chatmesh-replication] deprecated in-process polling disabled; use CLI --watch (${every}ms) or maintenance sweep`,
  );
}

export function stopMeshReplicator(): void {
  // No process-local timer is started by the app.
}

/** Test seam: waits for a single replication pass. */
export async function flushReplication(
  partitionKey?: string,
): Promise<PartitionReplicationResult> {
  if (partitionKey) return replicatePartition(partitionKey, { force: true });
  const results = await replicateAllPartitions();
  if (results.length === 0) {
    return { partitionKey: "none", writerNodeId: "none", epoch: 0, targets: [] };
  }
  return results[0]!;
}

/**
 * B75 backlog-aware replication lag: counts actual unapplied committed data
 * (eligible changes ahead of each target's durable checkpoint), not all
 * historical change-log rows.
 */
export async function replicationLagMs(): Promise<
  {
    partitionKey: string;
    targetNodeId: string;
    pendingChanges: number;
    oldestChangeAgeMs: number;
    checkpointAgeMs: number;
  }[]
> {
  if (!meshAppRoutingEnabled()) return [];
  const control = getDb();
  const ctx = await getAppMeshContext();
  const placements = await control.select().from(databasePlacements);
  const out: {
    partitionKey: string;
    targetNodeId: string;
    pendingChanges: number;
    oldestChangeAgeMs: number;
    checkpointAgeMs: number;
  }[] = [];
  for (const placement of placements) {
    if (!placement.writerNodeId || placement.migrationState !== "steady") continue;
    const writer = ctx.adapters.get(placement.writerNodeId);
    if (!writer) continue;
    const epoch = Number(placement.ownershipEpoch);
    const targets = [...ctx.adapters.keys()].filter((id) => id !== writer.id);
    const policies = await loadTargetPolicies(control, placement.partitionKey, targets);
    for (const targetId of targets) {
      const policy = policies.get(targetId);
      if (!policy || !policy.enabled || policy.mode !== MODE_ROW_STANDBY) continue;
      const target = ctx.adapters.get(targetId);
      if (!target) continue;
      try {
        const checkpoint = await readTargetCheckpoint(
          target,
          placement.partitionKey,
          writer.id,
        );
        const cursor: ReplicationCursor =
          checkpoint && checkpoint.sourceEpoch === epoch
            ? { xid: checkpoint.lastChangeXid, id: checkpoint.lastChangeId }
            : { xid: 0, id: 0 };
        const stats = await pendingChangeStats(
          writer,
          placement.partitionKey,
          epoch,
          cursor,
        );
        if (stats.eligiblePending === 0) continue;
        out.push({
          partitionKey: placement.partitionKey,
          targetNodeId: targetId,
          pendingChanges: stats.eligiblePending,
          oldestChangeAgeMs: stats.oldestEligibleAgeMs,
          checkpointAgeMs: checkpoint
            ? Math.max(0, Date.now() - checkpoint.updatedAt.getTime())
            : 0,
        });
      } catch {
        // Ignore unreachable nodes for lag gauge; they surface as replication errors.
      }
    }
  }
  return out;
}

// Keep SQL helper imports referenced for migration compatibility.
void sql;
void partitionTransfers;
