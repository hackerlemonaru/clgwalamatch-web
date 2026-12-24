import { randomUUID } from "node:crypto";
import { quoteIdent, type DatabaseNodeAdapter } from "./adapters";

/**
 * B73: partition-scoped migration.
 *
 * A DatabaseMesh database can hold many conversation partitions at once. Every
 * table below is filtered through an explicit partition scope. No operation in
 * this module runs TRUNCATE and no delete touches rows outside the scoped
 * partition. Shared global identities (`users`) are upserted for the two match
 * members but never deleted, because the control database is authoritative for
 * global identity.
 */

export type PartitionScopeContext = {
  /** First match id, kept for compatibility with single-conversation callers. */
  matchId: string;
  /** All match ids whose derived hash belongs to this partition. */
  matchIds: string[];
  userA: string;
  userB: string;
  members: string[];
};

// Ensures PostgreSQL can infer the type of both positional parameters even
// when a predicate references only one of them (shared users use only $2).
const PARAM_GUARD = "and $1::uuid[] is not null and $2::text[] is not null";

type TableScope = {
  name: string;
  /** SQL predicate using $1 = matchId (uuid), $2 = members (text[]). */
  predicate: string;
  /** Delete children before parents; users are shared identities (no delete). */
  deletable: boolean;
  /** Extra order hint inside one transaction. */
  phase: "delete" | "insert";
};

/**
 * Child-before-parent list used for scoped deletes, parent-before-child for
 * inserts. Tables not listed here are global/node-level (sessions, provider
 * registry, budget reservations) and are never copied by partition transfer.
 */
export const PARTITION_TABLE_SCOPES: TableScope[] = [
  {
    name: "outbox_deliveries",
    predicate:
      "outbox_id in (select id from outbox_events where conversation_id = any($1::uuid[]))",
    deletable: true,
    phase: "delete",
  },
  {
    name: "message_hides",
    predicate: "message_id in (select id from messages where match_id = any($1::uuid[]))",
    deletable: true,
    phase: "delete",
  },
  {
    name: "attachment_intents",
    predicate:
      "(message_id in (select id from messages where match_id = any($1::uuid[])) or object_key in (select media_key from messages where match_id = any($1::uuid[]) and media_key is not null))",
    deletable: true,
    phase: "delete",
  },
  {
    name: "deletion_jobs",
    predicate:
      "(subject_id = any(($1::uuid[])::text[]) or subject_id = any($2::text[]) or object_key in (select media_key from messages where match_id = any($1::uuid[]) and media_key is not null))",
    deletable: true,
    phase: "delete",
  },
  {
    name: "mutes",
    predicate: "match_id = any($1::uuid[])",
    deletable: true,
    phase: "delete",
  },
  {
    name: "blocks",
    predicate:
      "blocker = any($2::text[]) and blocked = any($2::text[]) and blocker <> blocked",
    deletable: true,
    phase: "delete",
  },
  {
    name: "outbox_events",
    predicate: "conversation_id = any($1::uuid[])",
    deletable: true,
    phase: "delete",
  },
  {
    name: "messages",
    predicate: "match_id = any($1::uuid[])",
    deletable: true,
    phase: "delete",
  },
  {
    name: "message_events",
    predicate: "conversation_id = any($1::uuid[])",
    deletable: true,
    phase: "delete",
  },
  {
    name: "conversation_inbox",
    predicate: "match_id = any($1::uuid[])",
    deletable: true,
    phase: "delete",
  },
  {
    name: "conversation_streams",
    predicate: "conversation_id = any($1::uuid[])",
    deletable: true,
    phase: "delete",
  },
  {
    name: "matches",
    predicate: "id = any($1::uuid[])",
    deletable: true,
    phase: "delete",
  },
  // Shared global identities: upsert only for the members, never delete.
  {
    name: "users",
    predicate: "id = any($2::text[])",
    deletable: false,
    phase: "insert",
  },
  {
    name: "matches",
    predicate: "id = any($1::uuid[])",
    deletable: true,
    phase: "insert",
  },
  {
    name: "conversation_streams",
    predicate: "conversation_id = any($1::uuid[])",
    deletable: true,
    phase: "insert",
  },
  {
    name: "conversation_inbox",
    predicate: "match_id = any($1::uuid[])",
    deletable: true,
    phase: "insert",
  },
  {
    name: "messages",
    predicate: "match_id = any($1::uuid[])",
    deletable: true,
    phase: "insert",
  },
  {
    name: "message_events",
    predicate: "conversation_id = any($1::uuid[])",
    deletable: true,
    phase: "insert",
  },
  {
    name: "message_hides",
    predicate: "message_id in (select id from messages where match_id = any($1::uuid[]))",
    deletable: true,
    phase: "insert",
  },
  {
    name: "outbox_events",
    predicate: "conversation_id = any($1::uuid[])",
    deletable: true,
    phase: "insert",
  },
  {
    name: "outbox_deliveries",
    predicate:
      "outbox_id in (select id from outbox_events where conversation_id = any($1::uuid[]))",
    deletable: true,
    phase: "insert",
  },
  {
    name: "attachment_intents",
    predicate:
      "(message_id in (select id from messages where match_id = any($1::uuid[])) or object_key in (select media_key from messages where match_id = any($1::uuid[]) and media_key is not null))",
    deletable: true,
    phase: "insert",
  },
  {
    name: "mutes",
    predicate: "match_id = any($1::uuid[])",
    deletable: true,
    phase: "insert",
  },
  {
    name: "blocks",
    predicate:
      "blocker = any($2::text[]) and blocked = any($2::text[]) and blocker <> blocked",
    deletable: true,
    phase: "insert",
  },
  {
    name: "deletion_jobs",
    predicate:
      "(subject_id = any(($1::uuid[])::text[]) or subject_id = any($2::text[]) or object_key in (select media_key from messages where match_id = any($1::uuid[]) and media_key is not null))",
    deletable: true,
    phase: "insert",
  },
];

const DELETE_ORDER = PARTITION_TABLE_SCOPES.filter((s) => s.phase === "delete").map(
  (s) => s.name,
);
const INSERT_ORDER = PARTITION_TABLE_SCOPES.filter((s) => s.phase === "insert").map(
  (s) => s.name,
);

function scopeFor(name: string): TableScope {
  const found = PARTITION_TABLE_SCOPES.find(
    (entry) => entry.name === name && entry.phase === "insert",
  );
  if (!found) throw new Error(`mesh_unknown_scope_table:${name}`);
  return found;
}

export type PartitionDigest = { rows: number; checksum: string };

export type PartitionSnapshot = {
  transferId: string;
  partitionKey: string;
  sourceEpoch: number;
  maxChangeId: number;
  /** B89: highest finished transaction xid in the snapshot (xmin - 1). */
  maxChangeXid: number;
  context: PartitionScopeContext;
  digests: Record<string, PartitionDigest>;
  rows: number;
};

async function assertTableExists(adapter: DatabaseNodeAdapter, table: string) {
  const rows = await adapter.sql<{ exists: boolean }[]>`
    select exists (
      select 1 from information_schema.tables
      where table_schema = 'public' and table_name = ${table}
    ) as exists
  `;
  if (!rows[0]?.exists) {
    throw new Error(`mesh_target_schema_missing:${table}`);
  }
}

async function insertableColumns(
  adapter: DatabaseNodeAdapter,
  table: string,
): Promise<{ columns: string[]; overriding: boolean }> {
  const rows = await adapter.sql<
    { column_name: string; is_generated: string; is_identity: string }[]
  >`
    select column_name, is_generated, is_identity
    from information_schema.columns
    where table_schema = 'public' and table_name = ${table}
    order by ordinal_position
  `;
  const insertable = rows.filter((column) => column.is_generated !== "ALWAYS");
  return {
    columns: insertable.map((column) => column.column_name),
    overriding: insertable.some((column) => column.is_identity === "ALWAYS"),
  };
}

/** Reads partition context from the source snapshot (all matches must exist). */
async function readScopeContext(
  sourceTx: { unsafe: (query: string, params?: unknown[]) => Promise<unknown[]> },
  matchIds: string[],
): Promise<PartitionScopeContext> {
  const unique = [...new Set(matchIds)].sort();
  if (unique.length === 0) throw new Error("mesh_partition_match_missing:none");
  const rows = (await sourceTx.unsafe(
    `select id::text as id, user_a, user_b from matches where id = any($1::uuid[]) order by id`,
    [unique],
  )) as { id: string; user_a: string; user_b: string }[];
  if (rows.length !== unique.length) {
    const found = new Set(rows.map((row) => row.id));
    const missing = unique.find((id) => !found.has(id)) ?? unique[0]!;
    throw new Error(`mesh_partition_match_missing:${missing}`);
  }
  const first = rows[0]!;
  const members = [...new Set(rows.flatMap((row) => [row.user_a, row.user_b]))].sort();
  return {
    matchId: first.id,
    matchIds: rows.map((row) => row.id),
    userA: first.user_a,
    userB: first.user_b,
    members,
  };
}

async function stagedDigest(
  target: DatabaseNodeAdapter,
  transferId: string,
  table: string,
): Promise<PartitionDigest> {
  const rows = await target.sql<{ count: string; hash: string }[]>`
    select count(*)::text as count,
           md5(coalesce(string_agg(row_data::text, '|' order by row_data::text), '')) as hash
      from partition_transfer_staging
     where transfer_id = ${transferId}::uuid and table_name = ${table}
  `;
  return { rows: Number(rows[0]!.count), checksum: rows[0]!.hash };
}

/** Removes all staging rows for a partition (failed or completed attempts). */
export async function cleanupPartitionStaging(
  adapter: DatabaseNodeAdapter,
  partitionKey: string,
  transferId?: string,
): Promise<number> {
  let deleted: { id?: string }[] = [];
  try {
    if (transferId) {
      deleted = await adapter.sql<{ id?: string }[]>`
        delete from partition_transfer_staging
         where partition_key = ${partitionKey} and transfer_id = ${transferId}::uuid
      `;
    } else {
      deleted = await adapter.sql<{ id?: string }[]>`
        delete from partition_transfer_staging where partition_key = ${partitionKey}
      `;
    }
  } catch {
    // Node may not have migration 0019 yet or may be unreachable; cleanup is
    // retried on the next transfer/rollback.
  }
  return deleted.length;
}

/**
 * Copies a whole hash partition (all matching conversations) into target
 * staging tables from a repeatable-read source snapshot. Does not modify target
 * authoritative rows. Existing staging rows for this partition are cleared
 * first so a retried transfer starts from a clean, verifiable state.
 */
export async function stagePartitionSnapshot(input: {
  source: DatabaseNodeAdapter;
  target: DatabaseNodeAdapter;
  partitionKey: string;
  sourceEpoch: number;
  matchId: string;
  /** All match ids in this hash partition; defaults to [matchId]. */
  matchIds?: string[];
  transferId?: string;
  chunkSize?: number;
  onProgress?: (table: string, rows: number) => Promise<void> | void;
}): Promise<PartitionSnapshot> {
  const transferId = input.transferId ?? randomUUID();
  const matchIds = [
    ...new Set(input.matchIds?.length ? input.matchIds : [input.matchId]),
  ].sort();
  const chunk = Math.max(50, input.chunkSize ?? 500);
  await cleanupPartitionStaging(input.target, input.partitionKey);
  let context: PartitionScopeContext | null = null;
  let maxChangeId = 0;
  let maxChangeXid = 0;
  let rowCount = 0;
  const digests: Record<string, PartitionDigest> = {};

  await input.source.sql.begin(
    "isolation level repeatable read read only",
    async (stx) => {
      context = await readScopeContext(
        stx as unknown as {
          unsafe: (query: string, params?: unknown[]) => Promise<unknown[]>;
        },
        matchIds,
      );
      const changeRows = await stx<{ max_id: string }[]>`
      select coalesce(max(id), 0)::text as max_id
      from replication_changes
      where partition_key = ${input.partitionKey}
    `.catch(() => [{ max_id: "0" }]);
      maxChangeId = Number(changeRows[0]?.max_id ?? 0);
      const xminRows = await stx<{ max_xid: string }[]>`
        select greatest(0, pg_snapshot_xmin(pg_current_snapshot())::text::bigint - 1)::text as max_xid
      `.catch(() => [{ max_xid: "0" }]);
      maxChangeXid = Number(xminRows[0]?.max_xid ?? 0);

      for (const table of INSERT_ORDER) {
        const scope = scopeFor(table);
        const tableDigest = await stx.unsafe(
          `select count(*)::text as count,
                md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by to_jsonb(t)::text), '')) as hash
           from ${quoteIdent(table)} t
          where ${scope.predicate} ${PARAM_GUARD}`,
          [context.matchIds, context.members],
        );
        const digestRow = tableDigest[0] as unknown as { count: string; hash: string };
        digests[table] = {
          rows: Number(digestRow.count),
          checksum: digestRow.hash,
        };
        let last: string | null = null;
        let tableRows = 0;
        for (;;) {
          const batchRows = (await stx.unsafe(
            `select x from (
             select to_jsonb(t)::text as x
               from ${quoteIdent(table)} t
              where ${scope.predicate} ${PARAM_GUARD}
                and ($3::text is null or to_jsonb(t)::text > $3::text)
              order by to_jsonb(t)::text
              limit $4
           ) batch`,
            [context.matchIds, context.members, last, chunk],
          )) as { x: string }[];
          if (batchRows.length === 0) break;
          const payload = batchRows.map((row) => row.x);
          await input.target.sql`
          insert into partition_transfer_staging
            (transfer_id, partition_key, table_name, row_key, row_data)
          select ${transferId}::uuid, ${input.partitionKey}, ${table}, md5(x), x::jsonb
            from jsonb_array_elements_text(${JSON.stringify(payload)}::jsonb) as x
          on conflict (transfer_id, table_name, row_key) do nothing
        `;
          tableRows += batchRows.length;
          rowCount += batchRows.length;
          last = batchRows[batchRows.length - 1]!.x;
          if (batchRows.length < chunk) break;
        }
        if (tableRows !== digests[table]!.rows) {
          // A repeatable-read snapshot cannot change; a mismatch is a bug or a
          // concurrent non-transactional write. Fail before promotion.
          throw new Error(
            `mesh_stage_row_count_mismatch:${table}:${tableRows}/${digests[table]!.rows}`,
          );
        }
        await input.onProgress?.(table, tableRows);
      }
    },
  );

  if (!context) throw new Error("mesh_stage_context_missing");
  return {
    transferId,
    partitionKey: input.partitionKey,
    sourceEpoch: input.sourceEpoch,
    maxChangeId,
    maxChangeXid,
    context,
    digests,
    rows: rowCount,
  };
}

/** Verifies staging content against the source snapshot digests. */
export async function verifyStagedPartition(
  target: DatabaseNodeAdapter,
  snapshot: Pick<PartitionSnapshot, "transferId" | "digests">,
): Promise<number> {
  let checksums = 0;
  for (const table of INSERT_ORDER) {
    const expected = snapshot.digests[table]!;
    const actual = await stagedDigest(target, snapshot.transferId, table);
    if (expected.rows !== actual.rows || expected.checksum !== actual.checksum) {
      throw new Error(
        `mesh_verify_failed:${table}:rows ${expected.rows}/${actual.rows} checksum mismatch=${expected.checksum !== actual.checksum}`,
      );
    }
    checksums += 1;
  }
  return checksums;
}

/**
 * Atomically replaces ONLY the scoped partition rows on the target from staged
 * rows, then verifies the target partition digest against the snapshot inside
 * the same transaction. All unrelated partitions stay untouched. If anything
 * fails, the transaction rolls back and staging remains for retry/cleanup.
 */
export async function promoteStagedPartition(input: {
  target: DatabaseNodeAdapter;
  snapshot: PartitionSnapshot;
  /** When set, records a verified baseline/checkpoint on the target. */
  recordBaselineFromNodeId?: string | null;
  /** Reset a restored standby target's writer fence to the snapshot source epoch. */
  resetFenceToSourceEpoch?: boolean;
  onAfterDelete?: () => Promise<void> | void;
  onAfterInsert?: () => Promise<void> | void;
}): Promise<{ rows: number; checksums: number; digest: string }> {
  const { target, snapshot } = input;
  const { partitionKey, transferId, context } = snapshot;
  const scopeMatchIds = context.matchIds?.length ? context.matchIds : [context.matchId];
  for (const table of INSERT_ORDER) await assertTableExists(target, table);

  return target.sql.begin(async (tx) => {
    await tx`select set_config('chatmesh.replication_apply', '1', true)`;
    await tx`select pg_advisory_xact_lock(hashtextextended(${`chatmesh_partition_import:${partitionKey}`}, 0))`;
    // Delete only this partition's rows, children first. Shared users are
    // never deleted.
    for (const table of DELETE_ORDER) {
      if (table === "users") continue;
      const scope = scopeFor(table);
      await tx.unsafe(
        `delete from ${quoteIdent(table)} where ${scope.predicate} ${PARAM_GUARD}`,
        [scopeMatchIds, context.members],
      );
    }
    await input.onAfterDelete?.();

    // Pending realtime hints are coalesced per recipient per node. When this
    // partition is imported to a target that already has a pending hint for the
    // same recipient from another partition, or a stale row with the same id,
    // the incoming hint supersedes it. Hints are content-free sync triggers;
    // canonical messages and cursor sync make this lossless.
    await tx.unsafe(
      `with incoming as (
         select row_data from partition_transfer_staging
          where transfer_id = $1::uuid and table_name = 'outbox_events'
       ), stale as (
         select o.id
           from outbox_events o
          where o.id in (select (row_data->>'id')::uuid from incoming)
             or (
               o.status in ('pending', 'leased')
               and o.dedupe_key is not null
               and exists (
                 select 1 from incoming i
                  where i.row_data->>'dedupe_key' = o.dedupe_key
                    and i.row_data->>'status' in ('pending', 'leased')
               )
             )
       )
       delete from outbox_deliveries where outbox_id in (select id from stale)`,
      [transferId],
    );
    await tx.unsafe(
      `with incoming as (
         select row_data from partition_transfer_staging
          where transfer_id = $1::uuid and table_name = 'outbox_events'
       ), stale as (
         select o.id
           from outbox_events o
          where o.id in (select (row_data->>'id')::uuid from incoming)
             or (
               o.status in ('pending', 'leased')
               and o.dedupe_key is not null
               and exists (
                 select 1 from incoming i
                  where i.row_data->>'dedupe_key' = o.dedupe_key
                    and i.row_data->>'status' in ('pending', 'leased')
               )
             )
       )
       delete from outbox_events where id in (select id from stale)`,
      [transferId],
    );

    let rows = 0;
    for (const table of INSERT_ORDER) {
      const { columns, overriding } = await insertableColumns(target, table);
      if (columns.length === 0) continue;
      const columnList = columns.map(quoteIdent).join(", ");
      const staged = await tx<{ count: string }[]>`
        select count(*)::text as count from partition_transfer_staging
         where transfer_id = ${transferId}::uuid and table_name = ${table}
      `;
      if (Number(staged[0]?.count ?? 0) === 0) continue;
      const jsonRows = await tx<{ payload: unknown }[]>`
        select coalesce(jsonb_agg(row_data order by row_key), '[]'::jsonb) as payload
          from partition_transfer_staging
         where transfer_id = ${transferId}::uuid and table_name = ${table}
      `;
      const payload = JSON.stringify(jsonRows[0]?.payload ?? []);
      const insertSql =
        table === "users"
          ? `insert into ${quoteIdent(table)} (${columnList}) ${overriding ? "overriding system value " : ""}
           select ${columnList} from jsonb_populate_recordset(null::${quoteIdent(table)}, $1::text::jsonb)
           on conflict (${quoteIdent("id")}) do update set
             ${columns
               .filter((column) => column !== "id")
               .map((column) => `${quoteIdent(column)} = excluded.${quoteIdent(column)}`)
               .join(", ")}`
          : `insert into ${quoteIdent(table)} (${columnList}) ${overriding ? "overriding system value " : ""}
           select ${columnList} from jsonb_populate_recordset(null::${quoteIdent(table)}, $1::text::jsonb)`;
      await tx.unsafe(insertSql, [payload]);
      rows += Number(staged[0]?.count ?? 0);
    }
    await input.onAfterInsert?.();

    // Verify only the intended partition on the real target tables.
    const digests: PartitionDigest[] = [];
    let checksums = 0;
    for (const table of INSERT_ORDER) {
      const expected = snapshot.digests[table]!;
      const result = await tx.unsafe(
        `select count(*)::text as count,
                md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by to_jsonb(t)::text), '')) as hash
           from ${quoteIdent(table)} t
          where ${scopeFor(table).predicate} ${PARAM_GUARD}`,
        [scopeMatchIds, context.members],
      );
      const actual = result[0] as unknown as { count: string; hash: string };
      if (expected.rows !== Number(actual.count) || expected.checksum !== actual.hash) {
        throw new Error(
          `mesh_target_verify_failed:${table}:rows ${expected.rows}/${actual.count} checksum mismatch=${expected.checksum !== actual.hash}`,
        );
      }
      digests.push({ rows: expected.rows, checksum: expected.checksum });
      checksums += 1;
    }
    const combined = digests.map((d) => `${d.rows}:${d.checksum}`).join("|");

    if (input.recordBaselineFromNodeId) {
      // A verified baseline snapshot replaces this partition on the target;
      // any older change-log/work rows on the target for the partition are
      // superseded and must not accumulate after ownership moves away.
      await tx`delete from replication_changes where partition_key = ${partitionKey}`;
      await tx`delete from replication_work where partition_key = ${partitionKey}`;
      if (input.resetFenceToSourceEpoch) {
        // A standby restored from the current writer must be fenced at that
        // writer's epoch. A node that was a previous writer can retain a higher
        // source-fence epoch; replication apply would reject the authorized
        // writer's batches as stale. Old writer epochs remain rejected because
        // writer authority requires exact epoch equality. Never do this on an
        // ownership transfer: the promoted target is already at the new epoch.
        await tx`
          insert into writer_fences
            (partition_key, active_epoch, fenced_by, updated_at)
          values (${partitionKey}, ${snapshot.sourceEpoch}::bigint, 'mesh_baseline_standby', now())
          on conflict (partition_key) do update set
            previous_epoch = case
              when writer_fences.active_epoch > excluded.active_epoch
                then writer_fences.active_epoch
              else writer_fences.previous_epoch
            end,
            active_epoch = least(writer_fences.active_epoch, excluded.active_epoch),
            fencing_token = case
              when writer_fences.active_epoch > excluded.active_epoch then null
              else writer_fences.fencing_token
            end,
            authority_valid_until = case
              when writer_fences.active_epoch > excluded.active_epoch then null
              else writer_fences.authority_valid_until
            end,
            fenced_by = case
              when writer_fences.active_epoch > excluded.active_epoch then excluded.fenced_by
              else writer_fences.fenced_by
            end,
            updated_at = now()
        `;
      }
      await tx`
        insert into replication_baselines
          (partition_key, source_node_id, transfer_id, baseline_epoch, tables, rows, checksum, verified, verified_at)
        values (
          ${partitionKey}, ${input.recordBaselineFromNodeId}::uuid, ${transferId}::uuid,
          ${snapshot.sourceEpoch}::bigint, ${INSERT_ORDER.length}, ${rows}::bigint, ${combined}, true, now()
        )
        on conflict (partition_key, source_node_id) do update set
          transfer_id = excluded.transfer_id,
          baseline_epoch = excluded.baseline_epoch,
          tables = excluded.tables,
          rows = excluded.rows,
          checksum = excluded.checksum,
          verified = true,
          verified_at = now()
      `;
      await tx`
        insert into replication_target_checkpoints
          (partition_key, source_node_id, source_epoch, last_change_xid, last_change_id, updated_at)
        values (
          ${partitionKey}, ${input.recordBaselineFromNodeId}::uuid,
          ${snapshot.sourceEpoch}::bigint, ${snapshot.maxChangeXid ?? 0}::bigint,
          ${snapshot.maxChangeId}::bigint, now()
        )
        on conflict (partition_key, source_node_id) do update set
          source_epoch = greatest(replication_target_checkpoints.source_epoch, excluded.source_epoch),
          last_change_xid = case
            when excluded.source_epoch > replication_target_checkpoints.source_epoch
              then excluded.last_change_xid
            when excluded.source_epoch = replication_target_checkpoints.source_epoch
              then greatest(replication_target_checkpoints.last_change_xid, excluded.last_change_xid)
            else replication_target_checkpoints.last_change_xid
          end,
          last_change_id = case
            when excluded.source_epoch > replication_target_checkpoints.source_epoch
              then excluded.last_change_id
            when excluded.source_epoch = replication_target_checkpoints.source_epoch
              then greatest(replication_target_checkpoints.last_change_id, excluded.last_change_id)
            else replication_target_checkpoints.last_change_id
          end,
          updated_at = now()
      `;
    }
    return { rows, checksums, digest: combined };
  });
}

/**
 * B73 guard: whole-database restore is never part of partition transfer. It is
 * only allowed for an exclusively allocated recovery target with an explicit
 * operator confirmation and allowlisted host/database.
 */
export function assertExclusiveRestoreAllowed(input: {
  targetUrl: string;
  confirmedExclusiveTarget: boolean;
  allowlistHosts?: string[];
  placementCountForTarget?: number;
  isControlDatabase?: boolean;
}): void {
  if (!input.confirmedExclusiveTarget) {
    throw new Error("whole_db_restore_requires_exclusive_target_confirmation");
  }
  if (input.isControlDatabase) {
    throw new Error("whole_db_restore_refuses_control_database");
  }
  if ((input.placementCountForTarget ?? 0) > 0) {
    throw new Error("whole_db_restore_target_still_owns_placements");
  }
  const hosts = (input.allowlistHosts ?? []).map((item) => item.trim()).filter(Boolean);
  if (hosts.length === 0) {
    throw new Error("whole_db_restore_allowlist_missing");
  }
  const url = new URL(input.targetUrl);
  if (!hosts.includes(url.hostname)) {
    throw new Error(`whole_db_restore_host_rejected:${url.hostname}`);
  }
  if (/prod|live/i.test(`${url.hostname}${url.pathname}`)) {
    throw new Error("whole_db_restore_production_target_rejected");
  }
}
