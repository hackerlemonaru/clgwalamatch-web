import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { eq, inArray, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import {
  databasePlacements,
  matches,
  partitionReplicationState,
  partitionTransfers,
  providerNodes,
  users,
} from "@/lib/db/schema";
import { appendMessage, ensureConversation } from "@/lib/chatmesh/core/chat";
import {
  DatabaseMesh,
  DatabaseNodeAdapter,
  applyMigrationsToUrl,
} from "@/lib/chatmesh/dbmesh";
import {
  getAppMeshContext,
  prepareWriterAuthority,
  resetAppMeshForTests,
} from "@/lib/chatmesh/dbmesh/app-router";
import { withWriterContext } from "@/lib/chatmesh/dbmesh/context";
import {
  applyReplicationChanges,
  establishReplicationBaseline,
  failoverUnavailablePartition,
  pruneReplicationLog,
  replicatePartition,
  type ReplicationChange,
} from "@/lib/chatmesh/dbmesh/replication";

const suffix = randomUUID().slice(0, 8);
const DB_A = `cwm_fo_a_${suffix}`;
const DB_B = `cwm_fo_b_${suffix}`;

function replaceDbName(baseUrl: string, name: string): string {
  if (!baseUrl) return "";
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!hasDb)(
  "B76/B77/B79 safe unexpected failover with bounded authority",
  () => {
    const adminUrl = replaceDbName(TEST_DB, "postgres");
    const aUrl = replaceDbName(TEST_DB, DB_A);
    const bUrl = replaceDbName(TEST_DB, DB_B);
    const createdNodes: string[] = [];
    const createdPartitions: string[] = [];
    let nodeAId = "";
    let nodeBId = "";
    let adapterA: DatabaseNodeAdapter;
    let adapterB: DatabaseNodeAdapter;
    let mesh: Awaited<ReturnType<typeof getAppMeshContext>>["mesh"];
    const savedEnv: Record<string, string | undefined> = {};
    const envKeys = [
      "CHATMESH_APP_MESH",
      "CHATMESH_DB_NODE_1_ID",
      "CHATMESH_DB_NODE_1_URL",
      "CHATMESH_DB_NODE_2_ID",
      "CHATMESH_DB_NODE_2_URL",
      "CHATMESH_APP_INITIAL_NODE",
      "CHATMESH_DB_NODES",
      "CHATMESH_FAILOVER_CLOCK_SKEW_MS",
      "CHATMESH_FAILOVER_INFLIGHT_GRACE_MS",
      "CHATMESH_AUTHORITY_LEASE_MS",
    ];

    async function useContext() {
      const ctx = await getAppMeshContext();
      adapterA = ctx.adapters.get(nodeAId)!;
      adapterB = ctx.adapters.get(nodeBId)!;
      mesh = ctx.mesh;
      return ctx;
    }

    beforeAll(async () => {
      for (const key of envKeys) savedEnv[key] = process.env[key];
      const admin = postgres(adminUrl, { max: 1 });
      await admin.unsafe(`drop database if exists "${DB_A}" with (force)`);
      await admin.unsafe(`drop database if exists "${DB_B}" with (force)`);
      await admin.unsafe(`create database "${DB_A}"`);
      await admin.unsafe(`create database "${DB_B}"`);
      await admin.end();
      await applyMigrationsToUrl(aUrl);
      await applyMigrationsToUrl(bUrl);

      const control = getDb();
      const inserted = await control
        .insert(providerNodes)
        .values([
          {
            kind: "laptop-pg",
            name: `fo-node-a-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 100,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `fo:a:${suffix}`,
            config: {},
          },
          {
            kind: "laptop-pg",
            name: `fo-node-b-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 90,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `fo:b:${suffix}`,
            config: {},
          },
        ])
        .returning();
      nodeAId = inserted[0]!.id;
      nodeBId = inserted[1]!.id;
      createdNodes.push(nodeAId, nodeBId);

      delete process.env.CHATMESH_DB_NODES;
      process.env.CHATMESH_APP_MESH = "1";
      process.env.CHATMESH_DB_NODE_1_ID = nodeAId;
      process.env.CHATMESH_DB_NODE_1_URL = aUrl;
      process.env.CHATMESH_DB_NODE_2_ID = nodeBId;
      process.env.CHATMESH_DB_NODE_2_URL = bUrl;
      process.env.CHATMESH_APP_INITIAL_NODE = nodeAId;
      process.env.CHATMESH_FAILOVER_CLOCK_SKEW_MS = "100";
      process.env.CHATMESH_FAILOVER_INFLIGHT_GRACE_MS = "100";
      process.env.CHATMESH_AUTHORITY_LEASE_MS = "3000";
      await resetAppMeshForTests();
      await useContext();
    }, 120_000);

    afterAll(async () => {
      await resetAppMeshForTests();
      const control = getDb();
      if (createdNodes.length > 0) {
        await control
          .delete(providerNodes)
          .where(inArray(providerNodes.id, createdNodes));
      }
      if (createdPartitions.length > 0) {
        await control
          .delete(partitionTransfers)
          .where(inArray(partitionTransfers.partitionKey, createdPartitions));
        await control
          .delete(partitionReplicationState)
          .where(inArray(partitionReplicationState.partitionKey, createdPartitions));
        await control
          .delete(databasePlacements)
          .where(inArray(databasePlacements.partitionKey, createdPartitions));
      }
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      const admin = postgres(adminUrl, { max: 1 });
      await admin.unsafe(`drop database if exists "${DB_A}" with (force)`);
      await admin.unsafe(`drop database if exists "${DB_B}" with (force)`);
      await admin.end();
    }, 60_000);

    type Seeded = {
      partitionKey: string;
      matchId: string;
      userA: string;
      userB: string;
      clientIds: string[];
    };

    async function seed(tag: string, messages = 2): Promise<Seeded> {
      const userA = `fo-a-${tag}-${suffix}`;
      const userB = `fo-b-${tag}-${suffix}`;
      let matchId = "";
      let partitionKey = "";
      for (let attempt = 0; attempt < 128; attempt += 1) {
        matchId = randomUUID();
        partitionKey = DatabaseMesh.partitionForConversation(matchId);
        if (!createdPartitions.includes(partitionKey)) break;
      }
      expect(createdPartitions).not.toContain(partitionKey);
      createdPartitions.push(partitionKey);
      await mesh.ensurePlacement(partitionKey, nodeAId, 1);
      await adapterA.setFenceEpoch(partitionKey, 1, `fo:init:${tag}`, {
        fencingToken: `fo-token-${tag}-${suffix}`,
      });
      await withWriterContext({ partitionKey, epoch: 1 }, () =>
        adapterA.db.transaction(async (tx) => {
          await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${partitionKey}, true),
                 set_config('chatmesh.writer_epoch', '1', true)
        `);
          await tx.insert(users).values([
            {
              id: userA,
              name: `FO A ${tag}`,
              email: `${userA}@test.invalid`,
              ageVerifiedAt: new Date(),
            },
            {
              id: userB,
              name: `FO B ${tag}`,
              email: `${userB}@test.invalid`,
              ageVerifiedAt: new Date(),
            },
          ]);
          await tx.insert(matches).values({ id: matchId, userA, userB });
          await ensureConversation(tx, { matchId, userA, userB });
        }),
      );
      const clientIds: string[] = [];
      for (let i = 1; i <= messages; i += 1) {
        const clientId = `fo-${tag}-m-${i}-${suffix}`;
        const res = await mesh.runOnWriter(partitionKey, (db) =>
          db.transaction((tx) =>
            appendMessage(tx, {
              matchId,
              senderId: userA,
              clientId,
              body: `${tag} message ${i}`,
              kind: "text",
            }),
          ),
        );
        expect(res.status).toBe("created");
        clientIds.push(clientId);
      }
      return { partitionKey, matchId, userA, userB, clientIds };
    }

    async function appendDirect(
      adapter: DatabaseNodeAdapter,
      p: Seeded,
      epoch: number,
      clientId: string,
      authority?: { fencingToken: string; authorityValidUntil: number },
    ) {
      return withWriterContext(
        {
          partitionKey: p.partitionKey,
          epoch,
          ...(authority ?? {}),
        },
        () =>
          adapter.db.transaction((tx) =>
            appendMessage(tx, {
              matchId: p.matchId,
              senderId: p.userA,
              clientId,
              body: `direct ${clientId}`,
              kind: "text",
            }),
          ),
      );
    }

    async function messageIds(adapter: DatabaseNodeAdapter, matchId: string) {
      const rows = await adapter.sql<{ client_id: string }[]>`
      select client_id from messages where match_id = ${matchId}::uuid order by client_id
    `;
      return rows.map((r) => r.client_id).sort();
    }

    it("refuses promotion without a verified baseline and checkpoint, and fails over safely when gates pass", async () => {
      const p = await seed("baseline", 2);
      // Row replication exists and target checkpoint is current, but no verified
      // baseline snapshot has been established yet.
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      await expect(
        failoverUnavailablePartition({
          partitionKey: p.partitionKey,
          toNodeId: nodeBId,
          actor: "operator",
          reason: "source unavailable",
        }),
      ).rejects.toThrow(
        /failover_failed:verify_baseline:baseline_snapshot_missing_or_unverified/,
      );
      expect((await mesh.getPlacement(p.partitionKey))?.migrationState).toBe("rollback");
      expect((await mesh.getPlacement(p.partitionKey))?.writerNodeId).toBe(nodeAId);
      const resumed = await mesh.rollbackTransfer({
        partitionKey: p.partitionKey,
        actor: "operator",
      });
      expect(resumed.writerNodeId).toBe(nodeAId);

      const baseline = await establishReplicationBaseline({
        partitionKey: p.partitionKey,
        targetNodeId: nodeBId,
      });
      expect(baseline.checksums).toBeGreaterThan(10);
      expect(await messageIds(adapterB, p.matchId)).toEqual([...p.clientIds].sort());

      const control = getDb();
      await control
        .update(databasePlacements)
        .set({ authorityValidUntil: new Date(Date.now() + 5_000) })
        .where(eq(databasePlacements.partitionKey, p.partitionKey));
      const oldPlacement = (await mesh.getPlacement(p.partitionKey))!;
      // Capture an old-epoch change batch before the ownership transfer and
      // reverse baseline prune the old writer's change log.
      const oldChanges = await adapterA.sql<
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
       where partition_key = ${p.partitionKey}
       order by id limit 1
    `;
      const result = await failoverUnavailablePartition({
        partitionKey: p.partitionKey,
        toNodeId: nodeBId,
        actor: "operator",
        reason: "source unavailable",
      });
      expect(result.placement.writerNodeId).toBe(nodeBId);
      expect(result.placement.ownershipEpoch).toBe(oldPlacement.ownershipEpoch + 1);
      expect(result.sourceFenced).toBe(true);
      expect(result.baselineVerified).toBe(true);
      expect(result.rpoBoundMs).toBeGreaterThanOrEqual(0);
      expect(result.reverseBaseline.ok).toBe(true);
      if (result.reverseBaseline.ok) {
        expect(result.reverseBaseline.status).toBe("established");
      }

      // After the transfer lifecycle the old writer is re-baselined as a
      // standby at the active epoch. Old epoch and stale tokens are rejected
      // on A, including a writer holding the promoted epoch.
      await expect(appendDirect(adapterA, p, 1, `fo-old-${suffix}`)).rejects.toThrow(
        /epoch|authority/i,
      );
      await expect(
        appendDirect(
          adapterA,
          p,
          result.placement.ownershipEpoch,
          `fo-promoted-epoch-on-old-${suffix}`,
          {
            fencingToken: "wrong-token",
            authorityValidUntil: Date.now() + 10_000,
          },
        ),
      ).rejects.toThrow(/epoch|token|authority/i);
      expect(await adapterA.readFenceEpoch(p.partitionKey)).toBe(
        result.placement.ownershipEpoch,
      );
      const reverseCheckpoint = await adapterA.sql<
        { source_epoch: string; verified: boolean }[]
      >`
        select c.source_epoch::text as source_epoch, b.verified
          from replication_target_checkpoints c
          join replication_baselines b
            on b.partition_key = c.partition_key and b.source_node_id = c.source_node_id
         where c.partition_key = ${p.partitionKey}
           and c.source_node_id = ${nodeBId}::uuid
      `;
      expect(reverseCheckpoint[0]).toMatchObject({
        source_epoch: String(result.placement.ownershipEpoch),
        verified: true,
      });

      // Target accepts new writes under the new epoch and responses are durable.
      const accepted = await appendDirect(
        adapterB,
        p,
        result.placement.ownershipEpoch,
        `fo-new-${suffix}`,
      );
      expect(accepted.status).toBe("created");
      expect(await messageIds(adapterB, p.matchId)).toEqual(
        [...p.clientIds, `fo-new-${suffix}`].sort(),
      );
      expect(await messageIds(adapterA, p.matchId)).toEqual([...p.clientIds].sort());

      // Delayed replication batch from the old source arriving after promotion
      // is rejected by the target's higher writer fence epoch.
      const delayed: ReplicationChange[] = oldChanges.map((row) => ({
        id: Number(row.id),
        tableName: row.table_name,
        op: row.op,
        rowData: row.row_data,
        oldData: row.old_data,
      }));
      await expect(
        applyReplicationChanges(adapterB, delayed, {
          partitionKey: p.partitionKey,
          sourceNodeId: nodeAId,
          sourceEpoch: oldPlacement.ownershipEpoch,
        }),
      ).rejects.toThrow(/replication_stale_epoch/);

      // The old source still has stale data; no old data was fabricated or lost
      // silently: the reported loss window is measurable from the checkpoint.
      expect(await messageIds(adapterA, p.matchId)).not.toContain(`fo-new-${suffix}`);
    }, 60_000);

    it("re-establishes a verified reverse baseline after failover, supports repeated failover/failback, incremental catch-up, old-epoch rejection and safe pruning", async () => {
      const p = await seed("reverse", 2);
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      await establishReplicationBaseline({
        partitionKey: p.partitionKey,
        targetNodeId: nodeBId,
      });

      // Failover A -> B at epoch 2. The lifecycle must establish a verified
      // baseline on A from B at epoch 2, not leave A's old checkpoint behind.
      const fo1 = await failoverUnavailablePartition({
        partitionKey: p.partitionKey,
        toNodeId: nodeBId,
        actor: "operator",
        reason: "reverse baseline test",
      });
      expect(fo1.placement).toEqual({ writerNodeId: nodeBId, ownershipEpoch: 2 });
      expect(fo1.reverseBaseline).toMatchObject({ ok: true, status: "established" });
      const checkpointA = await adapterA.sql<
        { source_epoch: string; last_change_id: string }[]
      >`
        select source_epoch::text as source_epoch, last_change_id::text as last_change_id
          from replication_target_checkpoints
         where partition_key = ${p.partitionKey} and source_node_id = ${nodeBId}::uuid
      `;
      expect(checkpointA[0]?.source_epoch).toBe("2");
      const baselineA = await adapterA.sql<
        { verified: boolean; baseline_epoch: string }[]
      >`
        select verified, baseline_epoch::text as baseline_epoch
          from replication_baselines
         where partition_key = ${p.partitionKey} and source_node_id = ${nodeBId}::uuid
      `;
      expect(baselineA[0]).toMatchObject({ verified: true, baseline_epoch: "2" });
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );

      // Incremental catch-up at epoch 2 after the reverse baseline.
      const revWrite = `fo-rev-new-${suffix}`;
      expect((await appendDirect(adapterB, p, 2, revWrite)).status).toBe("created");
      const caught = await replicatePartition(p.partitionKey, { force: true });
      expect(caught.caughtUp).toBe(true);
      expect(await messageIds(adapterA, p.matchId)).toContain(revWrite);

      // Pruning is safe only after the required target acknowledges the epoch.
      const pruned = await pruneReplicationLog({ partitionKey: p.partitionKey });
      expect(
        pruned.pruned.find((row) => row.partitionKey === p.partitionKey)?.deleted ?? 0,
      ).toBeGreaterThan(0);

      // Signed failback B -> A at epoch 3; B must get a fresh verified
      // baseline/checkpoint from A for epoch 3.
      const fo2 = await failoverUnavailablePartition({
        partitionKey: p.partitionKey,
        toNodeId: nodeAId,
        actor: "operator",
        reason: "signed failback",
      });
      expect(fo2.placement).toEqual({ writerNodeId: nodeAId, ownershipEpoch: 3 });
      expect(fo2.reverseBaseline).toMatchObject({ ok: true, status: "established" });
      const checkpointB = await adapterB.sql<{ source_epoch: string }[]>`
        select source_epoch::text as source_epoch
          from replication_target_checkpoints
         where partition_key = ${p.partitionKey} and source_node_id = ${nodeAId}::uuid
      `;
      expect(checkpointB[0]?.source_epoch).toBe("3");

      // Old epoch batch to B is rejected after failback.
      const staleBatch: ReplicationChange[] = [
        {
          id: 999_999_999,
          xid: 999_999_999,
          tableName: "mutes",
          op: "D",
          rowData: null,
          oldData: { match_id: p.matchId, user_id: p.userA },
        },
      ];
      await expect(
        applyReplicationChanges(adapterB, staleBatch, {
          partitionKey: p.partitionKey,
          sourceNodeId: nodeAId,
          sourceEpoch: 2,
        }),
      ).rejects.toThrow(/replication_stale_epoch/);

      // Repeated failback writer accepts new writes and replicates to B at epoch 3.
      const failbackWrite = `fo-failback-new-${suffix}`;
      expect((await appendDirect(adapterA, p, 3, failbackWrite)).status).toBe("created");
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      expect(await messageIds(adapterB, p.matchId)).toContain(failbackWrite);
    }, 120_000);

    it("rejects stale recovery points unless data loss is explicitly accepted", async () => {
      const p = await seed("rpo", 1);
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      await establishReplicationBaseline({
        partitionKey: p.partitionKey,
        targetNodeId: nodeBId,
      });
      await adapterB.sql`
      update replication_target_checkpoints
         set updated_at = now() - interval '1 hour'
       where partition_key = ${p.partitionKey}
    `;
      await expect(
        failoverUnavailablePartition({
          partitionKey: p.partitionKey,
          toNodeId: nodeBId,
          actor: "operator",
          reason: "source unavailable",
          maxAcceptableRpoMs: 120_000,
        }),
      ).rejects.toThrow(/failover_failed:verify_checkpoint:recovery_point_unsuitable/);
      expect((await mesh.getPlacement(p.partitionKey))?.migrationState).toBe("rollback");
      expect((await mesh.getPlacement(p.partitionKey))?.writerNodeId).toBe(nodeAId);
      // Writes are paused while ownership is unresolved (placement is not steady).
      await expect(
        mesh.runOnWriter(p.partitionKey, (db) =>
          db.transaction((tx) =>
            appendMessage(tx, {
              matchId: p.matchId,
              senderId: p.userA,
              clientId: `fo-rpo-paused-${suffix}`,
              body: "paused",
              kind: "text",
            }),
          ),
        ),
      ).rejects.toThrow(/mesh_writer_paused_fenced/);
      const restored = await mesh.rollbackTransfer({
        partitionKey: p.partitionKey,
        actor: "operator",
      });
      expect(restored.migrationState).toBe("steady");
    }, 60_000);

    it("rejects promotion when the target is unhealthy or schema is incompatible", async () => {
      const p = await seed("health", 1);
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      await establishReplicationBaseline({
        partitionKey: p.partitionKey,
        targetNodeId: nodeBId,
      });
      const control = getDb();
      await control
        .update(providerNodes)
        .set({ state: "quarantined" })
        .where(eq(providerNodes.id, nodeBId));
      await expect(
        failoverUnavailablePartition({
          partitionKey: p.partitionKey,
          toNodeId: nodeBId,
          actor: "operator",
          reason: "source unavailable",
        }),
      ).rejects.toThrow(/failover_failed:verify_target_health:target_not_healthy/);
      expect((await mesh.getPlacement(p.partitionKey))?.migrationState).toBe("rollback");
      await control
        .update(providerNodes)
        .set({ state: "healthy" })
        .where(eq(providerNodes.id, nodeBId));
      await mesh.rollbackTransfer({ partitionKey: p.partitionKey, actor: "operator" });

      // Schema gate: temporarily rename the target's baseline table.
      await adapterB.sql`alter table replication_baselines rename to replication_baselines_broken`;
      try {
        await expect(
          failoverUnavailablePartition({
            partitionKey: p.partitionKey,
            toNodeId: nodeBId,
            actor: "operator",
            reason: "source unavailable",
          }),
        ).rejects.toThrow(/failover_failed:verify_schema:schema_incompatible/);
      } finally {
        await adapterB.sql`alter table replication_baselines_broken rename to replication_baselines`;
      }
      await mesh.rollbackTransfer({ partitionKey: p.partitionKey, actor: "operator" });
    }, 60_000);

    it("allows only one winner when two failovers race for the same partition", async () => {
      const p = await seed("race", 1);
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      await establishReplicationBaseline({
        partitionKey: p.partitionKey,
        targetNodeId: nodeBId,
      });
      const results = await Promise.allSettled([
        failoverUnavailablePartition({
          partitionKey: p.partitionKey,
          toNodeId: nodeBId,
          actor: "controller-1",
          reason: "source unavailable",
        }),
        failoverUnavailablePartition({
          partitionKey: p.partitionKey,
          toNodeId: nodeBId,
          actor: "controller-2",
          reason: "source unavailable",
        }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(
        /failover_placement_cas_failed|failover_partition_not_steady|failover_failed/,
      );
      const placement = await mesh.getPlacement(p.partitionKey);
      expect(placement?.writerNodeId).toBe(nodeBId);
      expect(placement?.ownershipEpoch).toBe(2);
      expect(await adapterA.readFenceEpoch(p.partitionKey)).toBe(2);
      expect(await adapterB.readFenceEpoch(p.partitionKey)).toBe(2);
      const placed = fulfilled[0] as PromiseFulfilledResult<
        Awaited<ReturnType<typeof failoverUnavailablePartition>>
      >;
      expect(placed.value.placement.ownershipEpoch).toBe(2);
    }, 60_000);

    it("unreachable source failover waits out the bounded authority lease, fails closed without one, and fences old instances after expiry", async () => {
      const p = await seed("partition", 1);
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      await establishReplicationBaseline({
        partitionKey: p.partitionKey,
        targetNodeId: nodeBId,
      });
      const control = getDb();
      const oldToken = `fo-token-partition-${suffix}`;

      // Second partition for the no-lease fail-closed check must be seeded while
      // the source node URL is still valid.
      const p2 = await seed("nolease", 1);
      expect((await replicatePartition(p2.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      await establishReplicationBaseline({
        partitionKey: p2.partitionKey,
        targetNodeId: nodeBId,
      });
      await control
        .update(databasePlacements)
        .set({ authorityValidUntil: null })
        .where(eq(databasePlacements.partitionKey, p2.partitionKey));

      // Set the bounded lease only after slow fixture setup so the "during
      // lease" write is deterministic and never races setup duration.
      const originalLeaseExpiry = Date.now() + 800;
      await control
        .update(databasePlacements)
        .set({
          authorityValidUntil: new Date(originalLeaseExpiry),
          fencingToken: oldToken,
        })
        .where(eq(databasePlacements.partitionKey, p.partitionKey));

      // The promoting controller cannot reach the source database; a separate
      // old application instance still can (via its own direct adapter).
      process.env.CHATMESH_DB_NODE_1_URL =
        "postgres://cwm@127.0.0.1:1/cwm_fo_unreachable";
      await resetAppMeshForTests();
      await useContext();
      const oldInstance = new DatabaseNodeAdapter({
        id: nodeAId,
        name: "old-instance-a",
        url: aUrl,
        maxPool: 2,
      });
      try {
        try {
          const started = Date.now();
          const failoverPromise = failoverUnavailablePartition({
            partitionKey: p.partitionKey,
            toNodeId: nodeBId,
            actor: "promoter",
            reason: "network partition",
          });
          let settledEarly = false;
          await new Promise((resolve) => setTimeout(resolve, 100));
          const pending = await Promise.race([
            failoverPromise.then(() => "settled"),
            new Promise((resolve) => setTimeout(() => resolve("pending"), 10)),
          ]);
          settledEarly = pending === "settled";
          expect(settledEarly).toBe(false);

          // While the old lease is still valid the old instance's write can commit
          // on the partitioned source; the failover must not promote before expiry.
          const duringLease = await appendDirect(
            oldInstance,
            p,
            1,
            `fo-during-${suffix}`,
            {
              fencingToken: oldToken,
              authorityValidUntil: originalLeaseExpiry,
            },
          );
          expect(duringLease.status).toBe("created");

          const result = await failoverPromise;
          const elapsed = Date.now() - started;
          expect(result.placement.writerNodeId).toBe(nodeBId);
          expect(result.sourceFenced).toBe(false);
          expect(result.drained).toBe(false);
          expect(elapsed).toBeGreaterThanOrEqual(500);
          // After the bounded lease + skew + grace, the old instance is rejected
          // by the database authority check even though it still reaches old A.
          await expect(
            appendDirect(oldInstance, p, 1, `fo-after-${suffix}`, {
              fencingToken: oldToken,
              authorityValidUntil: originalLeaseExpiry,
            }),
          ).rejects.toThrow(/authority_expired|epoch|token/i);
          expect(await messageIds(oldInstance, p.matchId)).toContain(
            `fo-during-${suffix}`,
          );
          expect(await messageIds(oldInstance, p.matchId)).not.toContain(
            `fo-after-${suffix}`,
          );
          // A stale old application instance that still reaches the returning old
          // source presents its old (expired) bounded lease and is rejected. The
          // placement now names B, so normal app routing cannot write to old A.
          await expect(
            appendDirect(oldInstance, p, 1, `fo-return-${suffix}`, {
              fencingToken: oldToken,
              authorityValidUntil: originalLeaseExpiry,
            }),
          ).rejects.toThrow(/authority_expired|epoch|token/i);
          expect((await mesh.getPlacement(p.partitionKey))?.writerNodeId).toBe(nodeBId);
          // Acknowledged write made during the partition is measured as the
          // potential loss window (old source not drained), never claimed as zero.
          expect(result.rpoBoundMs).toBeGreaterThanOrEqual(0);

          // Unreachable source without any bounded authority lease: fail closed.
          await expect(
            failoverUnavailablePartition({
              partitionKey: p2.partitionKey,
              toNodeId: nodeBId,
              actor: "promoter",
              reason: "network partition without lease",
            }),
          ).rejects.toThrow(/source_authority_unbounded/);
          const paused = await mesh.getPlacement(p2.partitionKey);
          expect(paused?.writerNodeId).toBe(nodeAId);
          expect(paused?.migrationState).toBe("rollback");
        } finally {
          // Always restore the node URL so later tests never inherit a broken
          // environment even when an assertion above fails (B106).
          process.env.CHATMESH_DB_NODE_1_URL = aUrl;
          await resetAppMeshForTests();
          await useContext();
        }
      } finally {
        await oldInstance.close();
      }

      // Clean up the failed failover claim so p2 does not stay paused.
      await mesh
        .rollbackTransfer({
          partitionKey: p2.partitionKey,
          actor: "operator",
        })
        .catch(() => undefined);
    }, 60_000);

    it("B90: expired transaction cannot commit after lease expiry and failover uses the latest renewed expiry", async () => {
      const late = await seed("latelease", 1);
      expect(
        (await replicatePartition(late.partitionKey, { force: true })).caughtUp,
      ).toBe(true);
      const lateToken = `fo-token-latelease-${suffix}`;
      const validUntil = Date.now() + 500;
      await expect(
        adapterA.sql.begin(async (tx) => {
          await tx`select set_config('chatmesh.partition_key', ${late.partitionKey}, true),
                        set_config('chatmesh.writer_epoch', '1', true),
                        set_config('chatmesh.writer_fencing_token', ${lateToken}, true),
                        set_config('chatmesh.authority_valid_until_ms', ${String(validUntil)}, true)`;
          await tx`select chatmesh_assert_writer_authority(${late.partitionKey}, 1::bigint, ${lateToken}, to_timestamp(${validUntil} / 1000.0))`;
          await tx`insert into mutes (match_id, user_id) values (${late.matchId}::uuid, ${late.userA})`;
          await new Promise((resolve) => setTimeout(resolve, 900));
        }),
      ).rejects.toThrow(/authority_expired_commit/);
      const committedMutes = await adapterA.sql<{ count: string }[]>`
        select count(*)::text as count from mutes where match_id = ${late.matchId}::uuid
      `;
      expect(Number(committedMutes[0]!.count)).toBe(0);

      // Renewal bumps placement version and fails once a failover claim pauses writes.
      const p = await seed("renewrace", 1);
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      await establishReplicationBaseline({
        partitionKey: p.partitionKey,
        targetNodeId: nodeBId,
      });
      const control = getDb();
      await control
        .update(databasePlacements)
        .set({ authorityValidUntil: new Date(Date.now() - 5000) })
        .where(eq(databasePlacements.partitionKey, p.partitionKey));
      const ctx = await getAppMeshContext();
      const expiredPlacement = (await mesh.getPlacement(p.partitionKey))!;
      const renewed = await prepareWriterAuthority(ctx, expiredPlacement);
      expect(renewed.version).toBe(expiredPlacement.version + 1);
      expect(renewed.authorityValidUntil!.getTime()).toBeGreaterThan(Date.now() + 1500);

      // Source becomes unreachable; failover must wait for the renewed expiry
      // captured atomically by the claim, not the older expired timestamp.
      process.env.CHATMESH_DB_NODE_1_URL =
        "postgres://cwm@127.0.0.1:1/cwm_fo_unreachable";
      await resetAppMeshForTests();
      await useContext();
      const started = Date.now();
      const failoverPromise = failoverUnavailablePartition({
        partitionKey: p.partitionKey,
        toNodeId: nodeBId,
        actor: "promoter",
        reason: "network partition after renewal",
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      const fencedPlacement = await mesh.getPlacement(p.partitionKey);
      expect(fencedPlacement?.migrationState).toBe("fencing");
      const ctxDuring = await getAppMeshContext();
      await expect(
        prepareWriterAuthority(ctxDuring, {
          ...fencedPlacement!,
          migrationState: "fencing",
        }),
      ).rejects.toThrow(/paused/i);
      const result = await failoverPromise;
      const elapsed = Date.now() - started;
      expect(result.placement.writerNodeId).toBe(nodeBId);
      expect(elapsed).toBeGreaterThanOrEqual(1800);
      process.env.CHATMESH_DB_NODE_1_URL = aUrl;
      await resetAppMeshForTests();
      await useContext();
    }, 60_000);

    it("B113: baseline copies every conversation that hashes to the same partition", async () => {
      const first = await seed("collision-a", 2);
      const userA2 = `fo-a-collision-b-${suffix}`;
      const userB2 = `fo-b-collision-b-${suffix}`;
      let secondMatchId = "";
      for (let attempt = 0; attempt < 5000; attempt += 1) {
        const candidate = randomUUID();
        if (DatabaseMesh.partitionForConversation(candidate) === first.partitionKey) {
          secondMatchId = candidate;
          break;
        }
      }
      expect(secondMatchId).not.toBe("");
      await withWriterContext({ partitionKey: first.partitionKey, epoch: 1 }, () =>
        adapterA.db.transaction(async (tx) => {
          await tx.execute(sql`
            select set_config('chatmesh.partition_key', ${first.partitionKey}, true),
                   set_config('chatmesh.writer_epoch', '1', true)
          `);
          await tx.insert(users).values([
            {
              id: userA2,
              name: "FO Collision B A",
              email: `fo-collision-b-a-${suffix}@test.invalid`,
              ageVerifiedAt: new Date(),
            },
            {
              id: userB2,
              name: "FO Collision B B",
              email: `fo-collision-b-b-${suffix}@test.invalid`,
              ageVerifiedAt: new Date(),
            },
          ]);
          await tx
            .insert(matches)
            .values({ id: secondMatchId, userA: userA2, userB: userB2 });
          await ensureConversation(tx, {
            matchId: secondMatchId,
            userA: userA2,
            userB: userB2,
          });
        }),
      );
      const secondClientId = `fo-collision-b-m-1-${suffix}`;
      const appended = await mesh.runOnWriter(first.partitionKey, (db) =>
        db.transaction((tx) =>
          appendMessage(tx, {
            matchId: secondMatchId,
            senderId: userA2,
            clientId: secondClientId,
            body: "collision partition second conversation",
            kind: "text",
          }),
        ),
      );
      expect(appended.status).toBe("created");

      const baseline = await establishReplicationBaseline({
        partitionKey: first.partitionKey,
        targetNodeId: nodeBId,
      });
      expect(baseline.checksums).toBeGreaterThan(10);
      expect(await messageIds(adapterB, first.matchId)).toEqual(
        [...first.clientIds].sort(),
      );
      const replicaSecond = await adapterB.sql<{ client_id: string }[]>`
        select client_id from messages where match_id = ${secondMatchId}::uuid order by client_id
      `;
      expect(replicaSecond.map((row) => row.client_id)).toEqual([secondClientId]);
      const streams = await adapterB.sql<{ count: string }[]>`
        select count(*)::text as count from conversation_streams
         where conversation_id in (${first.matchId}::uuid, ${secondMatchId}::uuid)
      `;
      expect(Number(streams[0]!.count)).toBe(2);
    }, 60_000);
  },
);
