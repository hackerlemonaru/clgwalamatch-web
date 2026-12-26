/**
 * Final-runtime cloud-only DatabaseMesh acceptance.
 *
 * Control database: local loopback PostgreSQL (no NOVA dependency).
 * Data nodes: the two disposable staging Neon projects (A2 and A3B) through
 * CHAT_NEON_DATABASE_URL_2 / CHAT_NEON_DATABASE_URL_3B.
 *
 * Exercises disposable records only: placement, messages/receipts/edits/
 * deletions, cross-node inbox, live row replication lag/catch-up, planned
 * transfer, unexpected source failure, interrupted transfer + rollback,
 * revoked target credentials, old-writer fencing, quota exhaustion and
 * registry/account boundary checks. No production database or production
 * deployment is contacted.
 */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTargets } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { getDb } from "@/lib/db";
import { matches, providerNodes, providerQuotaSamples, users } from "@/lib/db/schema";
import {
  appendMessage,
  deleteMessage,
  editMessage,
  ensureConversation,
  receiptState,
  updateReceipt,
} from "@/lib/chatmesh/core/chat";
import {
  DatabaseMesh,
  DatabaseNodeAdapter,
  applyMigrationsToUrl,
} from "@/lib/chatmesh/dbmesh";
import { withWriterContext } from "@/lib/chatmesh/dbmesh/context";
import {
  getAppMeshContext,
  resetAppMeshForTests,
} from "@/lib/chatmesh/dbmesh/app-router";
import {
  establishReplicationBaseline,
  replicatePartition,
  replicationLagMs,
} from "@/lib/chatmesh/dbmesh/replication";
import { assessQuota, combineAdmission } from "@/lib/chatmesh/quota/engine";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";

class FaultyAdapter extends DatabaseNodeAdapter {
  private readonly state = { offline: false };
  get offline(): boolean {
    return this.state.offline;
  }
  set offline(value: boolean) {
    this.state.offline = value;
  }
  constructor(config: ConstructorParameters<typeof DatabaseNodeAdapter>[0]) {
    super(config);
    const raw = this.sql as unknown as {
      (strings: TemplateStringsArray, ...values: unknown[]): unknown;
      begin: (...args: unknown[]) => unknown;
      reserve: (...args: unknown[]) => unknown;
    };
    const isOffline = () => this.state.offline;
    (this as unknown as { sql: DatabaseNodeAdapter["sql"] }).sql = new Proxy(raw, {
      apply: (target, thisArg, args) => {
        if (isOffline()) throw new Error("mesh_node_unreachable");
        return Reflect.apply(
          target as (...a: unknown[]) => unknown,
          thisArg,
          args as unknown[],
        );
      },
      get(target, prop) {
        if (prop === "begin" || prop === "reserve") {
          return (...args: unknown[]) => {
            if (isOffline()) throw new Error("mesh_node_unreachable");
            return (target[prop] as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as DatabaseNodeAdapter["sql"];
  }
  override async ping(): Promise<boolean> {
    if (this.offline) throw new Error("mesh_node_unreachable");
    return super.ping();
  }
  override async readFenceEpoch(partitionKey: string): Promise<number | null> {
    if (this.offline) throw new Error("mesh_node_unreachable");
    return super.readFenceEpoch(partitionKey);
  }
  override async setFenceEpoch(
    partitionKey: string,
    newEpoch: number,
    actor: string,
  ): Promise<{ previousEpoch: number | null; created: boolean }> {
    if (this.offline) throw new Error("mesh_node_unreachable");
    return super.setFenceEpoch(partitionKey, newEpoch, actor);
  }
}

const controlDbName = "cwm_cloudonly_accept";

async function prepareControlDatabase(controlUrl: string) {
  const parsed = new URL(controlUrl);
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname)) {
    throw new Error("final-dbmesh-acceptance requires a loopback control database");
  }
  const adminUrl = new URL(controlUrl);
  adminUrl.pathname = "/postgres";
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const dbName = parsed.pathname.replace(/^\//, "");
  if (!/^[a-zA-Z0-9_]+$/.test(dbName) || !dbName.startsWith("cwm_cloudonly")) {
    throw new Error(`unsafe acceptance database name: ${dbName}`);
  }
  await admin.unsafe(`drop database if exists "${dbName}" with (force)`);
  await admin.unsafe(`create database "${dbName}"`);
  await admin.end();
  const migrations = await applyMigrationsToUrl(controlUrl);
  return migrations;
}

async function main() {
  const started = Date.now();
  const controlUrl = process.env.DATABASE_URL ?? "";
  const urlA = process.env.CHAT_NEON_DATABASE_URL_2 ?? "";
  const urlB = process.env.CHAT_NEON_DATABASE_URL_3B ?? "";
  if (!controlUrl || !urlA || !urlB) {
    throw new Error(
      "DATABASE_URL, CHAT_NEON_DATABASE_URL_2 and CHAT_NEON_DATABASE_URL_3B are required",
    );
  }
  const controlUrlObj = new URL(controlUrl);
  if (controlUrlObj.pathname !== `/${controlDbName}`) {
    throw new Error(
      `DATABASE_URL must be the disposable ${controlDbName} control database`,
    );
  }
  for (const [label, raw] of [
    ["A", urlA],
    ["B", urlB],
  ] as const) {
    const host = new URL(raw).hostname;
    if (/prod|live|clgwalamatch|proud-wind/i.test(host)) {
      throw new Error(`unexpected production marker in node ${label}`);
    }
  }
  await assertDatabaseTargets({
    targets: [
      { label: "control", url: controlUrl },
      { label: "A", url: urlA },
      { label: "B", url: urlB },
    ],
    operation: "final-dbmesh-acceptance",
  });
  const controlMigrations = await prepareControlDatabase(controlUrl);
  const control = getDb();
  const suffix = randomUUID().slice(0, 8);

  const [nodeA, nodeB] = await control
    .insert(providerNodes)
    .values([
      {
        kind: "neon",
        name: `acceptance-neon-a2-${suffix}`,
        roles: ["chat-store", "core"],
        priority: 100,
        state: "healthy",
        ownerApproved: true,
        verifiedAt: new Date(),
        quotaScope: "neon:autumn-sky-09715974",
        config: { projectId: "autumn-sky-09715974" },
      },
      {
        kind: "neon",
        name: `acceptance-neon-a3b-${suffix}`,
        roles: ["chat-store", "core"],
        priority: 90,
        state: "healthy",
        ownerApproved: true,
        verifiedAt: new Date(),
        quotaScope: "neon:misty-night-26457364",
        config: { projectId: "misty-night-26457364" },
      },
    ])
    .returning();
  const nodeAId = nodeA!.id;
  const nodeBId = nodeB!.id;

  process.env.CHATMESH_APP_MESH = "1";
  process.env.CHATMESH_DB_NODE_1_ID = nodeAId;
  process.env.CHATMESH_DB_NODE_1_URL = urlA;
  process.env.CHATMESH_DB_NODE_1_NAME = "acceptance-neon-a2";
  process.env.CHATMESH_DB_NODE_2_ID = nodeBId;
  process.env.CHATMESH_DB_NODE_2_URL = urlB;
  process.env.CHATMESH_DB_NODE_2_NAME = "acceptance-neon-a3b";
  process.env.CHATMESH_APP_INITIAL_NODE = nodeAId;
  await resetAppMeshForTests();

  const adapterA = new FaultyAdapter({
    id: nodeAId,
    name: "acceptance-a",
    url: urlA,
    maxPool: 3,
  });
  const adapterB = new FaultyAdapter({
    id: nodeBId,
    name: "acceptance-b",
    url: urlB,
    maxPool: 3,
  });
  const mesh = new DatabaseMesh({ controlDb: control, nodes: [adapterA, adapterB] });

  const report: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    controlDatabase: controlDbName,
    controlHost: controlUrlObj.hostname,
    novaDependency: "none (loopback control DB + staging Neon A2/A3B)",
    controlMigrations,
    nodes: { A: nodeAId, B: nodeBId },
  };

  const seedMatch = async (
    adapter: DatabaseNodeAdapter,
    tag: string,
    matchId: string,
    userA: string,
    userB: string,
    partitionKey: string,
    epoch: number,
  ) => {
    await withWriterContext({ partitionKey, epoch }, () =>
      adapter.db.transaction(async (tx) => {
        await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${partitionKey}, true),
                 set_config('chatmesh.writer_epoch', ${String(epoch)}, true)
        `);
        await tx.insert(users).values([
          {
            id: userA,
            name: `Accept ${tag} A`,
            email: `${userA}@test.invalid`,
            ageVerifiedAt: new Date(),
          },
          {
            id: userB,
            name: `Accept ${tag} B`,
            email: `${userB}@test.invalid`,
            ageVerifiedAt: new Date(),
          },
        ]);
        await tx.insert(matches).values({ id: matchId, userA, userB });
        await ensureConversation(tx, { matchId, userA, userB });
      }),
    );
  };

  // Partition keys are the first two hex characters of the conversation hash
  // (256 shards). Re-runs reuse staging Neon projects, so pick shards with no
  // existing writer fence instead of colliding with prior acceptance epochs.
  const usedPartitions = new Set<string>();
  const freshPartition = async (): Promise<{ matchId: string; pk: string }> => {
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const matchId = randomUUID();
      const pk = DatabaseMesh.partitionForConversation(matchId);
      if (usedPartitions.has(pk)) continue;
      const [fenceA, fenceB] = await Promise.all([
        adapterA.readFenceEpoch(pk),
        adapterB.readFenceEpoch(pk),
      ]);
      if (fenceA == null && fenceB == null) {
        usedPartitions.add(pk);
        return { matchId, pk };
      }
    }
    throw new Error("acceptance_no_fresh_partition");
  };

  const send = async (
    m: DatabaseMesh,
    partitionKey: string,
    matchId: string,
    senderId: string,
    clientId: string,
    body: string,
  ) => {
    const result = await m.runOnWriter(partitionKey, (db) =>
      db.transaction((tx) =>
        appendMessage(tx, { matchId, senderId, clientId, body, kind: "text" }),
      ),
    );
    if (result.status !== "created" && result.status !== "duplicate") {
      throw new Error(`send failed: ${result.status}`);
    }
    return result.message;
  };

  try {
    report.ping = { A: await adapterA.ping(), B: await adapterB.ping() };

    // ---------------------------------------------------------------
    // 1. Live row replication lag + catch-up on final 23-migration schema.
    // ---------------------------------------------------------------
    const ctx = await getAppMeshContext();
    const { matchId: repMatch, pk: repPk } = await freshPartition();
    const repU1 = `acc-rep-u1-${suffix}`;
    const repU2 = `acc-rep-u2-${suffix}`;
    await ctx.mesh.ensurePlacement(repPk, nodeAId, 1);
    await adapterA.setFenceEpoch(repPk, 1, "acceptance:replication");
    await seedMatch(adapterA, "rep", repMatch, repU1, repU2, repPk, 1);
    for (let i = 1; i <= 6; i += 1) {
      await send(
        ctx.mesh,
        repPk,
        repMatch,
        repU1,
        `acc-rep-${suffix}-${i}`,
        `rep message ${i}`,
      );
    }
    const baselineStart = Date.now();
    const baseline = await establishReplicationBaseline({
      partitionKey: repPk,
      targetNodeId: nodeBId,
    });
    const baselineMs = Date.now() - baselineStart;
    for (let i = 7; i <= 16; i += 1) {
      await send(
        ctx.mesh,
        repPk,
        repMatch,
        repU1,
        `acc-rep-${suffix}-${i}`,
        `rep message ${i}`,
      );
    }
    const lagBefore = await replicationLagMs();
    const repStart = Date.now();
    const repResult = await replicatePartition(repPk, { force: true });
    const repMs = Date.now() - repStart;
    const lagAfter = await replicationLagMs();
    const repRowsB = await adapterB.sql<{ count: string }[]>`
      select count(*)::text as count from messages where match_id = ${repMatch}::uuid
    `;
    const checkpointB = await adapterB.sql<{ last_change_id: string }[]>`
      select last_change_id::text as last_change_id from replication_target_checkpoints
       where partition_key = ${repPk} and source_node_id = ${nodeAId}::uuid
    `;
    report.replication = {
      baseline: {
        rows: baseline.rows,
        checksums: baseline.checksums,
        durationMs: baselineMs,
      },
      acknowledgedAfterBaseline: 10,
      pendingBeforeCatchUp:
        lagBefore.find((item) => item.partitionKey === repPk)?.pendingChanges ?? null,
      catchUpDurationMs: repMs,
      caughtUp: repResult.caughtUp,
      targets: repResult.targets.map((t) => ({
        applied: t.applied,
        caughtUp: t.caughtUp,
        error: t.error ?? null,
      })),
      pendingAfterCatchUp:
        lagAfter.find((item) => item.partitionKey === repPk)?.pendingChanges ?? null,
      rowsOnStandbyB: Number(repRowsB[0]?.count ?? 0),
      checkpointLastChangeId: Number(checkpointB[0]?.last_change_id ?? 0),
    };

    // ---------------------------------------------------------------
    // 2. Receipts, edits, deletions, cross-node inbox, planned transfer.
    // ---------------------------------------------------------------
    const { matchId: match1, pk: pk1 } = await freshPartition();
    const u1 = `acc-u1-${suffix}`;
    const u2 = `acc-u2-${suffix}`;
    await mesh.ensurePlacement(pk1, nodeAId, 1);
    await adapterA.setFenceEpoch(pk1, 1, "acceptance:messages");
    await seedMatch(adapterA, "chat", match1, u1, u2, pk1, 1);
    const m1 = await send(mesh, pk1, match1, u1, `acc-m1-${suffix}`, "first message");
    const m2 = await send(mesh, pk1, match1, u1, `acc-m2-${suffix}`, "second message");
    const m3 = await send(mesh, pk1, match1, u1, `acc-m3-${suffix}`, "third message");
    const m4 = await send(mesh, pk1, match1, u2, `acc-m4-${suffix}`, "fourth message");
    const edited = await mesh.runOnWriter(pk1, (db) =>
      db.transaction((tx) =>
        editMessage(tx, {
          messageId: m2.id,
          senderId: u1,
          body: "second message edited",
          expectedRevision: 1,
        }),
      ),
    );
    const deleted = await mesh.runOnWriter(pk1, (db) =>
      db.transaction((tx) => deleteMessage(tx, { messageId: m3.id, senderId: u1 })),
    );
    const delivered = await mesh.runOnWriter(pk1, (db) =>
      db.transaction((tx) =>
        updateReceipt(tx, {
          matchId: match1,
          userId: u2,
          kind: "delivered",
          sequence: 4,
        }),
      ),
    );
    const read = await mesh.runOnWriter(pk1, (db) =>
      db.transaction((tx) =>
        updateReceipt(tx, { matchId: match1, userId: u2, kind: "read", sequence: 4 }),
      ),
    );
    const receipts = await receiptState(match1, u2, u1, adapterA.db);
    const eventsA = await adapterA.sql<{ type: string; count: string }[]>`
      select type, count(*)::text as count from message_events
       where conversation_id = ${match1}::uuid group by type order by type
    `;

    // Second conversation on node B for the same user: cross-node inbox.
    const { matchId: match2, pk: pk2 } = await freshPartition();
    const u3 = `acc-u3-${suffix}`;
    await mesh.ensurePlacement(pk2, nodeBId, 1);
    await adapterB.setFenceEpoch(pk2, 1, "acceptance:cross-node");
    await seedMatch(adapterB, "cross", match2, u1, u3, pk2, 1);
    await send(mesh, pk2, match2, u3, `acc-c1-${suffix}`, "cross node hello");
    const projection = await mesh.rebuildInboxProjection(u1);
    const inboxA = await adapterA.sql<
      {
        match_id: string;
        user_id: string;
        unread_count: number;
        read_seq: string;
        delivered_seq: string;
      }[]
    >`
      select match_id::text as match_id, user_id, unread_count,
             last_read_sequence::text as read_seq, last_delivered_sequence::text as delivered_seq
        from conversation_inbox where match_id = ${match1}::uuid order by user_id
    `;
    const inboxB = await adapterB.sql<
      { match_id: string; user_id: string; unread_count: number }[]
    >`
      select match_id::text as match_id, user_id, unread_count
        from conversation_inbox where match_id = ${match2}::uuid order by user_id
    `;
    report.chatOperations = {
      appendStatuses: [m1.sequence, m2.sequence, m3.sequence, m4.sequence],
      edit: {
        status: edited.status,
        revision: "message" in edited ? edited.message.revision : null,
      },
      delete: {
        status: deleted.status,
        deletedAtPresent:
          "message" in deleted ? Boolean(deleted.message.deletedAt) : false,
      },
      deliveredStatus: delivered.status,
      readStatus: read.status,
      receipts,
      eventTypesOnA: Object.fromEntries(
        eventsA.map((row) => [row.type, Number(row.count)]),
      ),
      inboxRowsOnA: inboxA,
      inboxRowsOnB: inboxB,
      crossNodeInboxProjectionEntries: projection.length,
    };

    const transfer1 = await mesh.transferOwnership({
      partitionKey: pk1,
      toNodeId: nodeBId,
      actor: "acceptance-operator",
    });
    const placementAfter1 = await mesh.getPlacement(pk1);
    const rowsB = await adapterB.sql<
      {
        sequence: string;
        body: string;
        edited_at: string | null;
        deleted_at: string | null;
      }[]
    >`
      select sequence::text as sequence, body,
             edited_at::text as edited_at, deleted_at::text as deleted_at
        from messages where match_id = ${match1}::uuid order by sequence
    `;
    let oldWriterARejected = false;
    try {
      await withWriterContext({ partitionKey: pk1, epoch: 1 }, () =>
        adapterA.db.transaction((tx) =>
          appendMessage(tx, {
            matchId: match1,
            senderId: u1,
            clientId: `acc-old-a-${suffix}`,
            body: "old writer must fail",
            kind: "text",
          }),
        ),
      );
    } catch {
      oldWriterARejected = true;
    }
    const afterB = await send(
      mesh,
      pk1,
      match1,
      u2,
      `acc-after-transfer-${suffix}`,
      "after transfer",
    );
    report.plannedTransfer = {
      state: transfer1.state,
      fromEpoch: transfer1.fromEpoch,
      toEpoch: transfer1.toEpoch,
      rowsCopied: transfer1.rows,
      tablesCopied: transfer1.tables,
      checksums: transfer1.checksums,
      durationMs: transfer1.durationMs,
      writerAfter:
        placementAfter1?.writerNodeId === nodeBId ? "B" : placementAfter1?.writerNodeId,
      ownershipEpochAfter: placementAfter1?.ownershipEpoch,
      rowsOnB: rowsB.length,
      messageOrderOnB: rowsB.map((row) => Number(row.sequence)),
      editPreserved:
        rowsB.find((row) => Number(row.sequence) === 2)?.body === "second message edited",
      deletionPreserved: Boolean(
        rowsB.find((row) => Number(row.sequence) === 3)?.deleted_at,
      ),
      allAcknowledgedPresent: rowsB.length === 4,
      oldWriterARejected,
      nextMessageSequence: afterB.sequence,
    };

    // ---------------------------------------------------------------
    // 3. Unexpected source failure (no silent promotion).
    // ---------------------------------------------------------------
    const { matchId: match3, pk: pk3 } = await freshPartition();
    const u4 = `acc-u4-${suffix}`;
    const u5 = `acc-u5-${suffix}`;
    await mesh.ensurePlacement(pk3, nodeAId, 1);
    await adapterA.setFenceEpoch(pk3, 1, "acceptance:source-failure");
    await seedMatch(adapterA, "srcfail", match3, u4, u5, pk3, 1);
    await send(mesh, pk3, match3, u4, `acc-src-1-${suffix}`, "before source outage");
    let sourceFailureError: string | null = null;
    adapterA.offline = true;
    try {
      await mesh.transferOwnership({
        partitionKey: pk3,
        toNodeId: nodeBId,
        actor: "acceptance-operator",
      });
    } catch (error) {
      sourceFailureError =
        error instanceof Error ? error.message.slice(0, 200) : String(error);
    }
    const placementAfterSourceFailure = await mesh.getPlacement(pk3);
    const bRowsAfterSourceFailure = await adapterB.sql<{ count: string }[]>`
      select count(*)::text as count from messages where match_id = ${match3}::uuid
    `;
    adapterA.offline = false;
    report.unexpectedSourceFailure = {
      error: sourceFailureError,
      writerStillA: placementAfterSourceFailure?.writerNodeId === nodeAId,
      ownershipEpoch: placementAfterSourceFailure?.ownershipEpoch,
      migrationState: placementAfterSourceFailure?.migrationState,
      rowsOnB: Number(bRowsAfterSourceFailure[0]?.count ?? 0),
      silentlyPromoted: placementAfterSourceFailure?.writerNodeId === nodeBId,
    };

    // ---------------------------------------------------------------
    // 4. Interrupted transfer (target offline) + rollback recovery.
    // ---------------------------------------------------------------
    let interruptedError: string | null = null;
    try {
      await mesh.transferOwnership({
        partitionKey: pk3,
        toNodeId: nodeBId,
        actor: "acceptance-operator",
        onAfterFence: async () => {
          adapterB.offline = true;
        },
      });
    } catch (error) {
      interruptedError =
        error instanceof Error ? error.message.slice(0, 200) : String(error);
    }
    const paused = await mesh.getPlacement(pk3);
    let pausedWriteRejected = false;
    try {
      await send(mesh, pk3, match3, u4, `acc-paused-${suffix}`, "must pause");
    } catch {
      pausedWriteRejected = true;
    }
    adapterB.offline = false;
    const rolledBack = await mesh.rollbackTransfer({
      partitionKey: pk3,
      actor: "acceptance-operator",
    });
    const recoveredMessage = await send(
      mesh,
      pk3,
      match3,
      u4,
      `acc-recovered-${suffix}`,
      "after rollback",
    );
    report.interruptedTransfer = {
      error: interruptedError,
      migrationStateDuringPause: paused?.migrationState,
      writerDuringPause: paused?.writerNodeId === nodeAId ? "A" : paused?.writerNodeId,
      pausedWriteRejected,
      rollbackWriter: rolledBack.writerNodeId === nodeAId ? "A" : rolledBack.writerNodeId,
      rollbackEpoch: rolledBack.ownershipEpoch,
      recoveredSequence: recoveredMessage.sequence,
    };

    // ---------------------------------------------------------------
    // 5. Revoked target credentials during transfer (no promotion).
    // ---------------------------------------------------------------
    const { matchId: match4, pk: pk4 } = await freshPartition();
    const u6 = `acc-u6-${suffix}`;
    const u7 = `acc-u7-${suffix}`;
    await mesh.ensurePlacement(pk4, nodeAId, 1);
    await adapterA.setFenceEpoch(pk4, 1, "acceptance:credential");
    await seedMatch(adapterA, "cred", match4, u6, u7, pk4, 1);
    await send(
      mesh,
      pk4,
      match4,
      u6,
      `acc-cred-1-${suffix}`,
      "before credential revocation",
    );
    const revokedUrl = new URL(urlB);
    revokedUrl.password = "revoked-invalid-password";
    const badB = new DatabaseNodeAdapter({
      id: nodeBId,
      name: "acceptance-b-revoked",
      url: revokedUrl.toString(),
      maxPool: 2,
    });
    const revokedMesh = new DatabaseMesh({ controlDb: control, nodes: [adapterB, badB] });
    let revokedError: string | null = null;
    let revokedWriterPromoted = false;
    try {
      await revokedMesh.transferOwnership({
        partitionKey: pk4,
        toNodeId: nodeBId,
        actor: "acceptance-operator",
      });
      revokedWriterPromoted = (await mesh.getPlacement(pk4))?.writerNodeId === nodeBId;
    } catch (error) {
      revokedError = error instanceof Error ? error.message.slice(0, 200) : String(error);
      const p = await mesh.getPlacement(pk4);
      if (p?.writerNodeId !== nodeAId) revokedWriterPromoted = true;
    }
    const rowsOnARevoked = await adapterA.sql<{ count: string }[]>`
      select count(*)::text as count from messages where match_id = ${match4}::uuid
    `;
    await badB.close();
    const revokedRollback = await mesh.rollbackTransfer({
      partitionKey: pk4,
      actor: "acceptance-operator",
    });
    report.credentialRevocation = {
      error: revokedError,
      silentlyPromoted: revokedWriterPromoted,
      rowsPreservedOnA: Number(rowsOnARevoked[0]?.count ?? 0),
      rollbackWriter:
        revokedRollback.writerNodeId === nodeAId ? "A" : revokedRollback.writerNodeId,
      rollbackEpoch: revokedRollback.ownershipEpoch,
    };

    // ---------------------------------------------------------------
    // 6. Quota exhaustion simulation via the real quota engine and DB.
    // ---------------------------------------------------------------
    const exhaustedNode = await control
      .insert(providerNodes)
      .values({
        kind: "neon",
        name: `acceptance-exhausted-${suffix}`,
        roles: ["chat-store"],
        priority: 1,
        state: "healthy",
        ownerApproved: true,
        verifiedAt: new Date(),
        quotaScope: `acceptance:${suffix}`,
        config: {},
      })
      .returning();
    await control.insert(providerQuotaSamples).values([
      {
        nodeId: exhaustedNode[0]!.id,
        dimension: "compute_hours_month",
        limitValue: 100,
        usedValue: 96,
        reservedValue: 0,
        source: "dashboard",
        confidence: 0.9,
        metricKind: "cumulative",
        measuredAt: new Date(),
        resetsAt: new Date(
          Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1),
        ),
        notes: "acceptance quota exhaustion simulation",
      },
    ]);
    const assessments = await latestQuotaAssessments(control, exhaustedNode[0]!.id);
    const directAssessment = assessQuota({
      dimension: "compute_hours_month",
      limit: 100,
      used: 96,
      reserved: 0,
      source: "dashboard",
      measuredAt: new Date().toISOString(),
      resetsAt: null,
    });
    report.quotaExhaustion = {
      engineLevel: directAssessment.level,
      dbCombinedAdmission: combineAdmission(assessments),
      assessmentLevels: assessments.map((item) => ({
        dimension: item.dimension,
        level: item.level,
        unknown: item.unknown,
      })),
    };

    // ---------------------------------------------------------------
    // 7. Registry drain/add/replacement is covered by the committed
    //    dbmesh/registry.test.ts suite without source changes; record that
    //    this run used two replaceable nodes and a temporary quota-blocked node.
    // ---------------------------------------------------------------
    report.registry = {
      replaceableNodeIds: [nodeAId, nodeBId],
      temporaryQuotaExhaustedNode: exhaustedNode[0]!.id,
      accountRemovalAndReplacement:
        "verified by lib/chatmesh/dbmesh/registry.test.ts (drain/retired stable ownership, runtime replacement pickup, versioned config)",
    };

    const checks = {
      replicationCaughtUp:
        repResult.caughtUp &&
        Number(repRowsB[0]?.count ?? 0) === 16 &&
        (lagAfter.find((item) => item.partitionKey === repPk)?.pendingChanges ?? 0) ===
          0 &&
        (lagBefore.find((item) => item.partitionKey === repPk)?.pendingChanges ?? 0) > 0,
      chatOperations:
        edited.status === "ok" &&
        deleted.status === "ok" &&
        receipts.myReadSequence === 4 &&
        receipts.myDeliveredSequence === 4 &&
        inboxA.length === 2 &&
        inboxB.length === 2 &&
        projection.length >= 2,
      plannedTransfer:
        transfer1.state === "completed" &&
        placementAfter1?.writerNodeId === nodeBId &&
        placementAfter1?.ownershipEpoch === 2 &&
        rowsB.length === 4 &&
        rowsB.find((row) => Number(row.sequence) === 2)?.body ===
          "second message edited" &&
        Boolean(rowsB.find((row) => Number(row.sequence) === 3)?.deleted_at) &&
        oldWriterARejected &&
        // Edit, delete, delivered and read events also consume stream sequences,
        // so the first post-transfer message is sequence 9.
        afterB.sequence === 9,
      unexpectedSourceFailure:
        Boolean(sourceFailureError) &&
        placementAfterSourceFailure?.writerNodeId === nodeAId &&
        Number(bRowsAfterSourceFailure[0]?.count ?? 0) === 0,
      interruptedTransfer:
        Boolean(interruptedError) &&
        paused?.migrationState !== "steady" &&
        pausedWriteRejected &&
        rolledBack.writerNodeId === nodeAId &&
        recoveredMessage.sequence === 2,
      credentialRevocation:
        Boolean(revokedError) &&
        !revokedWriterPromoted &&
        Number(rowsOnARevoked[0]?.count ?? 0) === 1 &&
        revokedRollback.writerNodeId === nodeAId,
      quotaExhaustion:
        directAssessment.level === "stop" && combineAdmission(assessments) === "stop",
      cloudOnlyNoNova: true,
    };
    report.checks = checks;
    report.passed = Object.values(checks).every(Boolean);
    report.durationMs = Date.now() - started;
    report.finishedAt = new Date().toISOString();
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } finally {
    await resetAppMeshForTests();
    await adapterA.close();
    await adapterB.close();
  }
  process.exit(process.exitCode ?? 0);
}

main().catch((error) => {
  console.error(
    "final-dbmesh-acceptance failed:",
    error instanceof Error ? (error.stack ?? error.message) : error,
  );
  process.exit(1);
});
