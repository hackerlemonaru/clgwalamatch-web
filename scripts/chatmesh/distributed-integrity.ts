/**
 * B97 distributed DatabaseMesh integrity verification.
 *
 * Queries the control database for actual placements, writer/canonical nodes,
 * fences and replication checkpoints, then connects to the real writer and
 * replica databases (not only the control database) to verify acknowledged
 * messages, event sequence continuity, receipts, inbox projections and
 * replication checkpoint ordering. No NOVA dependency.
 *
 * Usage:
 *   DATABASE_URL=<staging control> CHAT_NEON_DATABASE_URL_2=... \
 *   CHAT_NEON_DATABASE_URL_3B=... pnpm tsx scripts/chatmesh/distributed-integrity.ts \
 *     --out=.secrets/distributed-integrity.json
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import postgres from "postgres";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";
import { resolveClusterNodeUrl } from "@/lib/chatmesh/backup/node-url";
import {
  evaluateConversationIntegrity,
  writerChangeHighWaterMark,
  type ConversationCheckInput,
} from "@/lib/chatmesh/dbmesh/distributed-integrity";

function arg(name: string, fallback = ""): string {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(`--${name}=`.length) : fallback;
}

const OUT = arg("out", ".secrets/distributed-integrity.json");
const DATABASE_URL = arg("database-url", process.env.DATABASE_URL ?? "");
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");

type Placement = {
  partition_key: string;
  writer_node_id: string | null;
  canonical_node_id: string | null;
  ownership_epoch: string | number;
  migration_state: string;
  replication_state: string;
};
type RegistryRow = {
  id: string;
  name: string;
  config: Record<string, unknown> | null;
  secret_ref: string | null;
  endpoint: string | null;
  state: string;
  owner_approved: boolean;
};
type ReplicationRow = {
  partition_key: string;
  target_node_id: string;
  writer_node_id: string;
  writer_epoch: string | number;
  last_change_id: string | number;
  updated_at: Date | string | null;
};
type NodeAnalysis = {
  nodeId: string;
  name: string;
  host: string;
  database: string;
  fingerprint: string;
  reachable: boolean;
  error?: string;
  conversations: Map<string, ConversationCheckInput & { partitionKey: string }>;
  changeHeads: Map<string, number>;
  changeLogSequenceLast: number;
  fences: Map<string, number>;
  checkpoints: Map<
    string,
    { sourceEpoch: number; lastChangeId: number; updatedAt: Date | string | null }
  >;
  tablesPresent: boolean;
};

function partitionForConversation(conversationId: string): string {
  return `conv-${createHash("sha256").update(conversationId).digest("hex").slice(0, 2)}`;
}

async function analyzeNode(input: {
  id: string;
  name: string;
  url: string;
}): Promise<NodeAnalysis> {
  const analysis: NodeAnalysis = {
    nodeId: input.id,
    name: input.name,
    host: "",
    database: "",
    fingerprint: "",
    reachable: false,
    conversations: new Map(),
    changeHeads: new Map(),
    changeLogSequenceLast: 0,
    fences: new Map(),
    checkpoints: new Map(),
    tablesPresent: false,
  };
  const guard = await assertDatabaseTarget({
    url: input.url,
    operation: `distributed-integrity-node-${input.name}`,
  });
  if (!["staging", "loopback"].includes(guard.classification.role)) {
    throw new Error(
      `distributed_integrity_node_not_staging:${input.name}:${guard.classification.role}`,
    );
  }
  analysis.host = guard.classification.urlIdentity.hostname;
  analysis.database = guard.identity.database;
  analysis.fingerprint = guard.identity.fingerprint;
  const sql = postgres(input.url, {
    max: 1,
    connect_timeout: 20,
    idle_timeout: 5,
    prepare: false,
    fetch_types: false,
  });
  try {
    await sql`select 1`;
    const tableCount = await sql<{ c: number }[]>`
      select count(*)::int as c
      from information_schema.tables
      where table_schema='public'
        and table_name in ('messages','message_events','conversation_streams','conversation_inbox','replication_changes')
    `;
    analysis.tablesPresent = Number(tableCount[0]?.c ?? 0) >= 4;
    if (!analysis.tablesPresent) {
      analysis.reachable = true;
      return analysis;
    }
    const ids = await sql<{ id: string }[]>`
      select conversation_id::text as id from conversation_streams
      union
      select match_id::text as id from messages
      union
      select distinct conversation_id::text as id from message_events
      union
      select match_id::text as id from conversation_inbox
    `;
    const conversationIds = [...new Set(ids.map((row) => row.id))].filter((id) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
    );
    const conversationIdArray = `{${conversationIds.join(",")}}`;
    const streams = await sql<
      {
        conversation_id: string;
        last_sequence: string | number;
        min_replay_sequence: string | number;
      }[]
    >`
      select conversation_id::text as conversation_id, last_sequence, min_replay_sequence
      from conversation_streams
    `;
    const streamMap = new Map(
      streams.map((row) => [
        row.conversation_id,
        {
          last: Number(row.last_sequence),
          minReplay: Number(row.min_replay_sequence),
        },
      ]),
    );
    const msgRows = conversationIds.length
      ? await sql<
          {
            conversation_id: string;
            messages_count: number;
            duplicate_client_ids: number;
          }[]
        >`
          select m.match_id::text as conversation_id,
                 count(*)::int as messages_count,
                 (select count(*)::int from (
                    select client_id from messages m2
                    where m2.match_id = m.match_id and client_id is not null
                    group by client_id having count(*) > 1
                  ) d) as duplicate_client_ids
          from messages m
          where m.match_id = any(${conversationIdArray}::uuid[])
          group by m.match_id
        `
      : [];
    const msgMap = new Map(msgRows.map((row) => [row.conversation_id, row]));
    const eventRows = conversationIds.length
      ? await sql<
          {
            conversation_id: string;
            events_count: number;
            min_seq: number | null;
            max_seq: number | null;
            duplicate_sequences: number;
            created_events: number;
            receipt_events: number;
            max_receipt_seq: number | null;
          }[]
        >`
          select conversation_id::text as conversation_id,
                 count(*)::int as events_count,
                 min(sequence)::int as min_seq,
                 max(sequence)::int as max_seq,
                 (count(*) - count(distinct sequence))::int as duplicate_sequences,
                 count(*) filter (where type = 'message.created')::int as created_events,
                 count(*) filter (where type like 'receipt.%')::int as receipt_events,
                 max(case when type like 'receipt.%' then sequence end)::int as max_receipt_seq
          from message_events
          where conversation_id = any(${conversationIdArray}::uuid[])
          group by conversation_id
        `
      : [];
    const eventMap = new Map(eventRows.map((row) => [row.conversation_id, row]));
    const gapRows = conversationIds.length
      ? await sql<{ conversation_id: string; gaps: number }[]>`
          select conversation_id::text as conversation_id, count(*)::int as gaps
          from (
            select conversation_id, sequence,
                   lag(sequence) over (partition by conversation_id order by sequence) as prev
            from message_events
            where conversation_id = any(${conversationIdArray}::uuid[])
          ) x
          where prev is not null and sequence <> prev + 1
          group by conversation_id
        `
      : [];
    const gapMap = new Map(gapRows.map((row) => [row.conversation_id, row.gaps]));
    const inboxRows = conversationIds.length
      ? await sql<
          {
            conversation_id: string;
            inbox_rows: number;
            max_read: number | null;
            max_delivered: number | null;
          }[]
        >`
          select match_id::text as conversation_id,
                 count(*)::int as inbox_rows,
                 max(last_read_sequence)::int as max_read,
                 max(last_delivered_sequence)::int as max_delivered
          from conversation_inbox
          where match_id = any(${conversationIdArray}::uuid[])
          group by match_id
        `
      : [];
    const inboxMap = new Map(inboxRows.map((row) => [row.conversation_id, row]));
    const orphanRows = conversationIds.length
      ? await sql<{ conversation_id: string; orphans: number }[]>`
          select e.conversation_id::text as conversation_id, count(*)::int as orphans
          from message_events e
          where e.conversation_id = any(${conversationIdArray}::uuid[])
            and e.type = 'message.created'
            and e.entity_id is not null
            and not exists (select 1 from messages m where m.id = e.entity_id)
          group by e.conversation_id
        `
      : [];
    const orphanMap = new Map(
      orphanRows.map((row) => [row.conversation_id, row.orphans]),
    );

    for (const conversationId of conversationIds) {
      const stream = streamMap.get(conversationId);
      const msg = msgMap.get(conversationId);
      const event = eventMap.get(conversationId);
      const inbox = inboxMap.get(conversationId);
      const receipt = eventMap.get(conversationId);
      analysis.conversations.set(conversationId, {
        conversationId,
        partitionKey: partitionForConversation(conversationId),
        streamPresent: Boolean(stream),
        streamLastSequence: stream ? stream.last : null,
        eventsCount: Number(event?.events_count ?? 0),
        eventsMinSequence:
          event?.min_seq === null || event?.min_seq === undefined
            ? null
            : Number(event.min_seq),
        eventsMaxSequence:
          event?.max_seq === null || event?.max_seq === undefined
            ? null
            : Number(event.max_seq),
        duplicateSequences: Number(event?.duplicate_sequences ?? 0),
        sequenceGaps: Number(gapMap.get(conversationId) ?? 0),
        messagesCount: Number(msg?.messages_count ?? 0),
        messageCreatedEvents: Number(event?.created_events ?? 0),
        duplicateClientIds: Number(msg?.duplicate_client_ids ?? 0),
        inboxRows: Number(inbox?.inbox_rows ?? 0),
        lastReadSequence: inbox?.max_read ?? null,
        lastDeliveredSequence: inbox?.max_delivered ?? null,
        receiptEvents: Number(receipt?.receipt_events ?? 0),
        maxReceiptSequence: receipt?.max_receipt_seq ?? null,
        orphanCreatedEvents: Number(orphanMap.get(conversationId) ?? 0),
      });
    }

    // B75 safe log retention prunes acknowledged change rows, so max(id) can
    // be 0 or lower than a target's acknowledged checkpoint after retention.
    // The sequence last_value is the log high-water mark ever issued; compare
    // checkpoints against it to distinguish pruned history from a target that
    // claims changes the writer never issued.
    let sequenceLast = 0;
    try {
      const seqRows = await sql<{ last_value: string | number }[]>`
        select last_value from replication_changes_id_seq
      `;
      sequenceLast = Number(seqRows[0]?.last_value ?? 0);
    } catch {
      // Older/partial schemas may not expose the sequence; fall back below.
    }
    analysis.changeLogSequenceLast = sequenceLast;
    const headRows = await sql<{ partition_key: string; max_id: string | number }[]>`
      select partition_key, coalesce(max(id), 0) as max_id
      from replication_changes group by partition_key
    `;
    for (const row of headRows) {
      analysis.changeHeads.set(
        row.partition_key,
        writerChangeHighWaterMark(Number(row.max_id), sequenceLast),
      );
    }
    if (sequenceLast > 0) {
      const checkpointPartitions = await sql<{ partition_key: string }[]>`
        select distinct partition_key from replication_target_checkpoints
      `;
      for (const row of checkpointPartitions) {
        if (!analysis.changeHeads.has(row.partition_key)) {
          analysis.changeHeads.set(
            row.partition_key,
            writerChangeHighWaterMark(0, sequenceLast),
          );
        }
      }
    }
    const fenceRows = await sql<
      { partition_key: string; active_epoch: string | number }[]
    >`
      select partition_key, active_epoch from writer_fences
    `;
    for (const row of fenceRows) {
      analysis.fences.set(row.partition_key, Number(row.active_epoch));
    }
    const checkpointRows = await sql<
      {
        partition_key: string;
        source_node_id: string;
        source_epoch: string | number;
        last_change_id: string | number;
        updated_at: Date | string | null;
      }[]
    >`
      select partition_key, source_node_id::text as source_node_id,
             source_epoch, last_change_id, updated_at
        from replication_target_checkpoints
    `;
    for (const row of checkpointRows) {
      analysis.checkpoints.set(`${row.partition_key}:${row.source_node_id}`, {
        sourceEpoch: Number(row.source_epoch),
        lastChangeId: Number(row.last_change_id),
        updatedAt: row.updated_at,
      });
    }
    analysis.reachable = true;
    return analysis;
  } catch (error) {
    analysis.error = error instanceof Error ? error.message.slice(0, 200) : "unknown";
    return analysis;
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined);
  }
}

async function main() {
  const controlGuard = await assertDatabaseTarget({
    url: DATABASE_URL,
    operation: "distributed-integrity-control",
  });
  if (!["staging", "loopback"].includes(controlGuard.classification.role)) {
    throw new Error(
      `distributed_integrity_requires_staging_control:got=${controlGuard.classification.role}`,
    );
  }
  const control = postgres(DATABASE_URL, {
    max: 1,
    connect_timeout: 20,
    idle_timeout: 5,
    prepare: false,
    fetch_types: false,
  });
  try {
    const placements = await control<Placement[]>`
      select partition_key, writer_node_id, canonical_node_id, ownership_epoch,
             migration_state, replication_state
      from database_placements order by partition_key
    `;
    const registry = await control<RegistryRow[]>`
      select id, name, config, secret_ref, endpoint, state, owner_approved
      from provider_nodes where roles @> '["chat-store"]'::jsonb order by name
    `;
    const replication = await control<ReplicationRow[]>`
      select partition_key, target_node_id, writer_node_id, writer_epoch,
             last_change_id, updated_at
      from partition_replication_state order by partition_key, target_node_id
    `;
    const registryById = new Map(registry.map((row) => [row.id, row]));
    const neededIds = new Set<string>();
    for (const p of placements) {
      if (p.writer_node_id) neededIds.add(p.writer_node_id);
      if (p.canonical_node_id) neededIds.add(p.canonical_node_id);
    }
    for (const r of replication) neededIds.add(r.target_node_id);
    const failures: string[] = [];
    const nodes = new Map<string, NodeAnalysis>();
    for (const id of neededIds) {
      const row = registryById.get(id);
      if (!row) {
        failures.push(`node_unregistered:${id}`);
        continue;
      }
      const url = resolveClusterNodeUrl(row);
      if (!url) {
        failures.push(`node_url_missing:${row.name}`);
        continue;
      }
      const analysis = await analyzeNode({ id: row.id, name: row.name, url });
      nodes.set(id, analysis);
      if (!analysis.reachable)
        failures.push(`node_unreachable:${row.name}:${analysis.error ?? ""}`);
      if (!analysis.tablesPresent) failures.push(`node_tables_missing:${row.name}`);
    }

    const placementResults: Array<Record<string, unknown>> = [];
    let conversationChecks = 0;
    let replicaChecks = 0;
    for (const placement of placements) {
      const placementFailures: string[] = [];
      const writer = placement.writer_node_id
        ? nodes.get(placement.writer_node_id)
        : undefined;
      if (!writer || !writer.reachable) {
        placementFailures.push("writer_unreachable");
      }
      const fenceEpoch = writer?.fences.get(placement.partition_key) ?? null;
      if (writer?.reachable && fenceEpoch === null) {
        placementFailures.push("writer_fence_missing");
      } else if (fenceEpoch !== null && fenceEpoch < Number(placement.ownership_epoch)) {
        placementFailures.push(
          `writer_fence_behind_placement:${fenceEpoch}<${Number(placement.ownership_epoch)}`,
        );
      }
      const writerConversations = writer
        ? [...writer.conversations.values()].filter(
            (c) => c.partitionKey === placement.partition_key,
          )
        : [];
      const conversationResults: Array<Record<string, unknown>> = [];
      for (const conversation of writerConversations) {
        conversationChecks += 1;
        const check = evaluateConversationIntegrity(conversation);
        if (check.failures.length > 0) {
          placementFailures.push(
            `writer_integrity:${conversation.conversationId}:${check.failures.join(",")}`,
          );
        }
        if (conversation.eventsCount > 0 && conversation.eventsMinSequence !== 1) {
          placementFailures.push(
            `event_sequence_does_not_start_at_1:${conversation.conversationId}:${conversation.eventsMinSequence}`,
          );
        }
        const replicas: Array<Record<string, unknown>> = [];
        const placementEpoch = Number(placement.ownership_epoch);
        const replicaStates = replication.filter(
          (r) =>
            r.partition_key === placement.partition_key &&
            r.target_node_id !== placement.writer_node_id,
        );
        for (const state of replicaStates) {
          const target = nodes.get(state.target_node_id);
          if (!target || !target.reachable) {
            placementFailures.push(
              `replication_target_unreachable:${state.target_node_id}`,
            );
            continue;
          }
          replicaChecks += 1;
          const targetConversation = target.conversations.get(
            conversation.conversationId,
          );
          const writerHead =
            writer?.changeHeads.get(placement.partition_key) ??
            writer?.changeLogSequenceLast ??
            0;
          const actual = placement.writer_node_id
            ? target.checkpoints.get(
                `${placement.partition_key}:${placement.writer_node_id}`,
              )
            : undefined;
          const checkpoint = actual?.lastChangeId ?? 0;
          if (!actual) {
            placementFailures.push(
              `replication_checkpoint_missing:${placement.partition_key}:${target.name}`,
            );
          } else if (actual.sourceEpoch < placementEpoch) {
            placementFailures.push(
              `replication_checkpoint_stale_epoch:${placement.partition_key}:${target.name}:${actual.sourceEpoch}<${placementEpoch}`,
            );
          } else if (actual.sourceEpoch > placementEpoch) {
            placementFailures.push(
              `replication_checkpoint_ahead_of_writer_epoch:${placement.partition_key}:${target.name}:${actual.sourceEpoch}>${placementEpoch}`,
            );
          } else if (checkpoint > writerHead) {
            placementFailures.push(
              `replication_checkpoint_ahead_of_writer_changes:${placement.partition_key}:${checkpoint}>${writerHead}`,
            );
          }
          if (targetConversation) {
            const targetCheck = evaluateConversationIntegrity(targetConversation);
            if (targetCheck.failures.length > 0) {
              placementFailures.push(
                `replica_integrity:${target.name}:${conversation.conversationId}:${targetCheck.failures.join(",")}`,
              );
            }
          }
          replicas.push({
            targetNodeId: state.target_node_id,
            targetNodeName: target.name,
            checkpointSourceEpoch: actual?.sourceEpoch ?? null,
            writerEpoch: placementEpoch,
            controlMirrorWriterEpoch: Number(state.writer_epoch),
            controlMirrorLastChangeId: Number(state.last_change_id),
            lastChangeId: checkpoint,
            writerChangeHead: writerHead,
            checkpointWithinWriterLog:
              actual?.sourceEpoch === placementEpoch && checkpoint <= writerHead,
            replicaHasConversation: Boolean(targetConversation),
            replicaMessages: targetConversation?.messagesCount ?? 0,
            replicaEvents: targetConversation?.eventsCount ?? 0,
            replicaLastSequence: targetConversation?.streamLastSequence ?? null,
            writerMessages: conversation.messagesCount,
            writerLastSequence: conversation.streamLastSequence,
            checkpointUpdatedAt: actual?.updatedAt ?? state.updated_at,
          });
        }
        // Replica nodes may also hold data for this partition without a
        // control checkpoint row; verify integrity if present.
        for (const node of nodes.values()) {
          if (node.nodeId === placement.writer_node_id) continue;
          const replicaConversation = node.conversations.get(conversation.conversationId);
          if (!replicaConversation) continue;
          const targetCheck = evaluateConversationIntegrity(replicaConversation);
          if (targetCheck.failures.length > 0) {
            placementFailures.push(
              `replica_integrity:${node.name}:${conversation.conversationId}:${targetCheck.failures.join(",")}`,
            );
          }
        }
        conversationResults.push({
          conversationId: conversation.conversationId,
          writerNode: writer?.name ?? null,
          messages: conversation.messagesCount,
          events: conversation.eventsCount,
          lastSequence: conversation.streamLastSequence,
          inboxRows: conversation.inboxRows,
          receiptEvents: conversation.receiptEvents,
          ok:
            check.ok &&
            (conversation.eventsCount === 0 || conversation.eventsMinSequence === 1),
          failures: check.failures,
          replicas,
        });
      }
      if (replication.length === 0 && registry.length > 1) {
        placementFailures.push("no_replication_checkpoints");
      }
      placementResults.push({
        partitionKey: placement.partition_key,
        writerNodeId: placement.writer_node_id,
        writerNodeName: writer?.name ?? null,
        canonicalNodeId: placement.canonical_node_id,
        ownershipEpoch: Number(placement.ownership_epoch),
        fenceEpoch,
        migrationState: placement.migration_state,
        replicationState: placement.replication_state,
        writerChangeHead:
          writer?.changeHeads.get(placement.partition_key) ??
          writer?.changeLogSequenceLast ??
          0,
        conversations: conversationResults,
        ok: placementFailures.length === 0,
        failures: placementFailures,
      });
      failures.push(...placementFailures);
    }

    const output = {
      ok: failures.length === 0,
      generatedAt: new Date().toISOString(),
      control: {
        host: controlGuard.classification.urlIdentity.hostname,
        database: controlGuard.identity.database,
        fingerprint: controlGuard.identity.fingerprint,
        role: controlGuard.classification.role,
      },
      summary: {
        placements: placements.length,
        nodes: nodes.size,
        conversationsChecked: conversationChecks,
        replicaChecks,
        failures: failures.length,
      },
      nodes: [...nodes.values()].map((node) => ({
        nodeId: node.nodeId,
        name: node.name,
        host: node.host,
        database: node.database,
        fingerprint: node.fingerprint,
        reachable: node.reachable,
        tablesPresent: node.tablesPresent,
        conversations: node.conversations.size,
        changeHeads: Object.fromEntries(node.changeHeads),
        changeLogSequenceLast: node.changeLogSequenceLast,
        error: node.error ?? null,
      })),
      placements: placementResults,
      failures,
    };
    writeFileSync(OUT, JSON.stringify(output, null, 2));
    console.log(
      `distributed-integrity ok=${output.ok} placements=${placements.length} nodes=${nodes.size} conversations=${conversationChecks} replicaChecks=${replicaChecks} failures=${failures.length}`,
    );
    if (failures.length > 0) {
      console.error(failures.slice(0, 20).join("\n"));
      process.exitCode = 1;
    }
  } finally {
    await control.end({ timeout: 2 }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(
    "distributed-integrity failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
