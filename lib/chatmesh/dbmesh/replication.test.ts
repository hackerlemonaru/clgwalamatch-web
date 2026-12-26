import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import {
  databasePlacements,
  matches,
  partitionTransfers,
  providerNodes,
  replicationChanges,
  replicationSchedule,
  users,
} from "@/lib/db/schema";
import { appendMessage, ensureConversation } from "@/lib/chatmesh/core/chat";
import {
  DatabaseMesh,
  applyMigrationsToUrl,
  type DatabaseNodeAdapter,
} from "@/lib/chatmesh/dbmesh";
import {
  getAppMeshContext,
  resetAppMeshForTests,
} from "@/lib/chatmesh/dbmesh/app-router";
import { withWriterContext } from "@/lib/chatmesh/dbmesh/context";
import {
  applyReplicationChanges,
  pruneReplicationLog,
  replicatePartition,
  replicationLagMs,
  type ReplicationChange,
} from "@/lib/chatmesh/dbmesh/replication";

const suffix = randomUUID().slice(0, 8);
const DB_A = `cwm_rep_a_${suffix}`;
const DB_B = `cwm_rep_b_${suffix}`;

function replaceDbName(baseUrl: string, name: string): string {
  if (!baseUrl) return "";
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!hasDb)(
  "B74/B75/B78-B81 replication correctness and durable scheduling",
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
            name: `rep-node-a-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 100,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `rep:a:${suffix}`,
            config: {},
          },
          {
            kind: "laptop-pg",
            name: `rep-node-b-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 90,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `rep:b:${suffix}`,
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
          .delete(replicationSchedule)
          .where(inArray(replicationSchedule.partitionKey, createdPartitions));
        await control
          .delete(partitionTransfers)
          .where(inArray(partitionTransfers.partitionKey, createdPartitions));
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
      const userA = `rep-a-${tag}-${suffix}`;
      const userB = `rep-b-${tag}-${suffix}`;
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
      await adapterA.setFenceEpoch(partitionKey, 1, `rep:init:${tag}`);
      // Create the partition's users, match and conversation through the routed
      // writer context so the capture trigger records their change-log rows (and
      // tests dependency ordering during replication).
      await withWriterContext({ partitionKey, epoch: 1 }, () =>
        adapterA.db.transaction(async (tx) => {
          await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${partitionKey}, true),
                 set_config('chatmesh.writer_epoch', '1', true)
        `);
          await tx.insert(users).values([
            {
              id: userA,
              name: `Rep A ${tag}`,
              email: `${userA}@test.invalid`,
              ageVerifiedAt: new Date(),
            },
            {
              id: userB,
              name: `Rep B ${tag}`,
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
        const clientId = `rep-${tag}-m-${i}-${suffix}`;
        const result = await mesh.runOnWriter(partitionKey, (db) =>
          db.transaction((tx) =>
            appendMessage(tx, {
              matchId,
              senderId: userA,
              clientId,
              body: `${tag} body ${i}`,
              kind: "text",
            }),
          ),
        );
        expect(result.status).toBe("created");
        clientIds.push(clientId);
      }
      return { partitionKey, matchId, userA, userB, clientIds };
    }

    async function countOn(adapter: DatabaseNodeAdapter, table: string, matchId: string) {
      const rows = await adapter.sql.unsafe(
        `select count(*)::text as count from "${table}" where match_id = $1::uuid`,
        [matchId],
      );
      return Number((rows[0] as unknown as { count: string }).count);
    }

    async function messageIdsOn(adapter: DatabaseNodeAdapter, matchId: string) {
      const rows = await adapter.sql<{ client_id: string }[]>`
      select client_id from messages where match_id = ${matchId}::uuid order by client_id
    `;
      return rows.map((r) => r.client_id).sort();
    }

    it("registers durable work transactionally, catches up on trigger, advances target checkpoints and cleans work only after acknowledgement", async () => {
      const p = await seed("basic", 2);
      // Trigger registered durable work in the same transaction as the writes.
      const work = await adapterA.sql<{ epoch: string; last_change_id: string }[]>`
      select epoch::text as epoch, last_change_id::text as last_change_id
        from replication_work where partition_key = ${p.partitionKey}
    `;
      // One work row per committed transaction (seed transaction + each send).
      expect(work.length).toBeGreaterThanOrEqual(1);
      expect(work.every((row) => Number(row.epoch) === 1)).toBe(true);
      expect(Math.max(...work.map((row) => Number(row.last_change_id)))).toBeGreaterThan(
        0,
      );
      const changeRows = await adapterA.sql<{ id: string; xact_id: string | null }[]>`
      select id::text as id, xact_id::text as xact_id from replication_changes
       where partition_key = ${p.partitionKey} order by id
    `;
      expect(changeRows.length).toBeGreaterThan(0);
      expect(changeRows.every((row) => row.xact_id !== null)).toBe(true);

      const result = await replicatePartition(p.partitionKey, { force: true });
      expect(result.caughtUp).toBe(true);
      expect(result.pending).toBe(0);
      expect(result.targets).toHaveLength(1);
      expect(result.targets[0]!.caughtUp).toBe(true);
      expect(result.targets[0]!.error).toBeUndefined();

      // Complete messages and events reached the standby, with checkpoint advanced.
      expect(await messageIdsOn(adapterB, p.matchId)).toEqual([...p.clientIds].sort());
      const checkpoint = await adapterB.sql<
        { source_epoch: string; last_change_id: string }[]
      >`
      select source_epoch::text as source_epoch, last_change_id::text as last_change_id
        from replication_target_checkpoints
       where partition_key = ${p.partitionKey} and source_node_id = ${nodeAId}::uuid
    `;
      expect(checkpoint).toHaveLength(1);
      expect(Number(checkpoint[0]!.source_epoch)).toBe(1);
      const maxSourceId = Math.max(...changeRows.map((r) => Number(r.id)));
      expect(Number(checkpoint[0]!.last_change_id)).toBeGreaterThanOrEqual(maxSourceId);

      // Work row acknowledged only after required standby checkpoint advanced.
      const remainingWork = await adapterA.sql<{ count: string }[]>`
      select count(*)::text as count from replication_work
       where partition_key = ${p.partitionKey}
    `;
      expect(Number(remainingWork[0]!.count)).toBe(0);

      // Replication lag gauge reports actual pending data, not historical rows.
      expect(await replicationLagMs()).toEqual([]);
      await adapterA.sql.begin(async (tx) => {
        await tx`select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                      set_config('chatmesh.writer_epoch', '1', true)`;
        await tx`insert into mutes (match_id, user_id) values (${p.matchId}::uuid, ${p.userA})`;
      });
      const lag = await replicationLagMs();
      expect(
        lag.find((item) => item.partitionKey === p.partitionKey)?.pendingChanges,
      ).toBe(1);
      await replicatePartition(p.partitionKey, { force: true });
      expect(await countOn(adapterB, "mutes", p.matchId)).toBe(1);
      expect(await replicationLagMs()).toEqual([]);
    }, 60_000);

    it("orders replication by commit visibility: delayed earlier-id transaction A and later-id B both reach standby", async () => {
      const p = await seed("commit-order", 1);
      const seedRep = await replicatePartition(p.partitionKey, { force: true });
      expect(seedRep.caughtUp).toBe(true);

      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let markInserted!: () => void;
      const aInserted = new Promise<void>((resolve) => {
        markInserted = resolve;
      });
      let changeAId = 0;
      const txA = withWriterContext({ partitionKey: p.partitionKey, epoch: 1 }, () =>
        adapterA.db.transaction(async (tx) => {
          await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                 set_config('chatmesh.writer_epoch', '1', true)
        `);
          await tx.execute(sql`
          insert into mutes (match_id, user_id) values (${p.matchId}::uuid, ${p.userA})
        `);
          const [row] = await tx
            .select({ id: replicationChanges.id })
            .from(replicationChanges)
            .where(
              and(
                eq(replicationChanges.partitionKey, p.partitionKey),
                eq(replicationChanges.tableName, "mutes"),
              ),
            )
            .orderBy(desc(replicationChanges.id))
            .limit(1);
          changeAId = Number(row!.id);
          markInserted();
          await gateA;
        }),
      );
      await aInserted;

      // Transaction B allocates a later change id and commits while A is open.
      await withWriterContext({ partitionKey: p.partitionKey, epoch: 1 }, () =>
        adapterA.db.transaction(async (tx) => {
          await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                 set_config('chatmesh.writer_epoch', '1', true)
        `);
          await tx.execute(sql`
          insert into mutes (match_id, user_id) values (${p.matchId}::uuid, ${p.userB})
        `);
        }),
      );

      const changes = await adapterA.sql<
        { id: string; user_id: string; table_name: string }[]
      >`
      select id::text as id, row_data->>'user_id' as user_id, table_name
        from replication_changes
       where partition_key = ${p.partitionKey}
         and table_name = 'mutes'
       order by id
    `;
      const changeB = changes.find((row) => row.user_id === p.userB);
      expect(changeAId).toBeGreaterThan(0);
      expect(changeB).toBeDefined();
      // A's earlier sequence id is not visible yet, but B's later id proves A < B.
      expect(changeAId).toBeLessThan(Number(changeB!.id));

      // Replication runs before A commits: B must NOT be applied out of order.
      const beforeA = await replicatePartition(p.partitionKey, { force: true });
      expect(beforeA.caughtUp).toBe(false);
      expect(await countOn(adapterB, "mutes", p.matchId)).toBe(0);
      const checkpointBefore = await adapterB.sql<{ last_change_id: string }[]>`
      select last_change_id::text as last_change_id from replication_target_checkpoints
       where partition_key = ${p.partitionKey} and source_node_id = ${nodeAId}::uuid
    `;
      expect(Number(checkpointBefore[0]!.last_change_id)).toBeLessThan(changeAId);

      // A commits; both transactions must now reach the standby.
      releaseA();
      await txA;
      const afterA = await replicatePartition(p.partitionKey, { force: true });
      expect(afterA.caughtUp).toBe(true);
      expect(await countOn(adapterB, "mutes", p.matchId)).toBe(2);
      const checkpointAfter = await adapterB.sql<{ last_change_id: string }[]>`
      select last_change_id::text as last_change_id from replication_target_checkpoints
       where partition_key = ${p.partitionKey} and source_node_id = ${nodeAId}::uuid
    `;
      expect(Number(checkpointAfter[0]!.last_change_id)).toBeGreaterThanOrEqual(
        Number(changeB!.id),
      );
    }, 60_000);

    it("B89: never skips changes when an earlier xid owns a later change id and a later xid owns an earlier uncommitted id", async () => {
      const p = await seed("xid-order", 1);
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );

      let releaseY!: () => void;
      const gateY = new Promise<void>((resolve) => {
        releaseY = resolve;
      });
      let markXStarted!: () => void;
      const xStarted = new Promise<void>((resolve) => {
        markXStarted = resolve;
      });
      let markYInserted!: () => void;
      const yInserted = new Promise<void>((resolve) => {
        markYInserted = resolve;
      });
      let xidX = 0;
      let xidY = 0;
      let changeYId = 0;

      // Tx X gets the earlier xid and stays open until Tx Y has allocated an
      // earlier change id.
      const txX = adapterA.db.transaction(async (tx) => {
        await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                 set_config('chatmesh.writer_epoch', '1', true)
        `);
        const xidRows = await tx.execute(
          sql`select pg_current_xact_id()::text::bigint as xid`,
        );
        xidX = Number(
          (xidRows as unknown as { xid: string | number }[])[0]?.xid ??
            (xidRows as unknown as { rows?: { xid: string | number }[] }).rows?.[0]?.xid,
        );
        markXStarted();
        await yInserted;
        await tx.execute(
          sql`insert into mutes (match_id, user_id) values (${p.matchId}::uuid, ${p.userB})`,
        );
      });
      await xStarted;

      // Tx Y gets the later xid but allocates the earlier change id, then
      // remains uncommitted while Tx X (earlier xid, later change id) commits.
      const txY = adapterA.db.transaction(async (tx) => {
        await tx.execute(sql`
          select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                 set_config('chatmesh.writer_epoch', '1', true)
        `);
        const xidRows = await tx.execute(
          sql`select pg_current_xact_id()::text::bigint as xid`,
        );
        xidY = Number(
          (xidRows as unknown as { xid: string | number }[])[0]?.xid ??
            (xidRows as unknown as { rows?: { xid: string | number }[] }).rows?.[0]?.xid,
        );
        await tx.execute(
          sql`insert into mutes (match_id, user_id) values (${p.matchId}::uuid, ${p.userA})`,
        );
        const myChange = await tx.execute(sql`
          select max(id)::text as id from replication_changes
           where partition_key = ${p.partitionKey} and table_name = 'mutes'
        `);
        changeYId = Number(
          (myChange as unknown as { id: string }[])[0]?.id ??
            (myChange as unknown as { rows?: { id: string }[] }).rows?.[0]?.id,
        );
        markYInserted();
        await gateY;
      });
      await yInserted;
      await txX;

      // Only X's committed change is externally visible while Y is open.
      const rowsBeforeY = await adapterA.sql<
        { id: string; xact_id: string; user_id: string }[]
      >`
        select id::text as id, coalesce(xact_id::text::bigint, 0)::text as xact_id,
               row_data->>'user_id' as user_id
          from replication_changes
         where partition_key = ${p.partitionKey} and table_name = 'mutes'
         order by id
      `;
      const changeX = rowsBeforeY.find((row) => row.user_id === p.userB)!;
      expect(xidX).toBeGreaterThan(0);
      expect(xidY).toBeGreaterThan(xidX);
      expect(changeX).toBeDefined();
      expect(Number(changeX.xact_id)).toBe(xidX);
      // Earlier xid owns the later change id; later xid owns earlier uncommitted id.
      expect(changeYId).toBeGreaterThan(0);
      expect(changeYId).toBeLessThan(Number(changeX.id));

      // Replication while Y is uncommitted applies X only and advances the xid
      // cursor to X's xid, not past Y's earlier change id. Y is not applied.
      const before = await replicatePartition(p.partitionKey, { force: true });
      expect(before.targets[0]!.error).toBeUndefined();
      expect(await countOn(adapterB, "mutes", p.matchId)).toBe(1);
      const targetMutesBefore = await adapterB.sql<{ user_id: string }[]>`
        select user_id from mutes where match_id = ${p.matchId}::uuid
      `;
      expect(targetMutesBefore.map((row) => row.user_id)).toEqual([p.userB]);
      const cpBefore = await adapterB.sql<
        { last_change_xid: string; last_change_id: string }[]
      >`
        select last_change_xid::text as last_change_xid, last_change_id::text as last_change_id
          from replication_target_checkpoints
         where partition_key = ${p.partitionKey} and source_node_id = ${nodeAId}::uuid
      `;
      expect(Number(cpBefore[0]!.last_change_xid)).toBe(xidX);

      // Replay of the same pass is idempotent and still leaves Y pending.
      const replay = await replicatePartition(p.partitionKey, { force: true });
      expect(replay.targets[0]!.applied).toBe(0);
      expect(await countOn(adapterB, "mutes", p.matchId)).toBe(1);

      releaseY();
      await txY;
      const rowsAfterY = await adapterA.sql<
        { id: string; xact_id: string; user_id: string }[]
      >`
        select id::text as id, coalesce(xact_id::text::bigint, 0)::text as xact_id,
               row_data->>'user_id' as user_id
          from replication_changes
         where partition_key = ${p.partitionKey} and table_name = 'mutes'
         order by id
      `;
      const changeY = rowsAfterY.find((row) => row.user_id === p.userA)!;
      expect(Number(changeY.id)).toBe(changeYId);
      expect(Number(changeY.xact_id)).toBe(xidY);
      const after = await replicatePartition(p.partitionKey, { force: true });
      expect(after.caughtUp).toBe(true);
      expect(await countOn(adapterB, "mutes", p.matchId)).toBe(2);
      const targetUsers = await adapterB.sql<{ user_id: string }[]>`
        select user_id from mutes where match_id = ${p.matchId}::uuid order by user_id
      `;
      expect(targetUsers.map((row) => row.user_id)).toEqual([p.userA, p.userB].sort());
      const cpAfter = await adapterB.sql<
        { last_change_xid: string; last_change_id: string }[]
      >`
        select last_change_xid::text as last_change_xid, last_change_id::text as last_change_id
          from replication_target_checkpoints
         where partition_key = ${p.partitionKey} and source_node_id = ${nodeAId}::uuid
      `;
      expect(Number(cpAfter[0]!.last_change_xid)).toBe(xidY);
      expect(Number(cpAfter[0]!.last_change_id)).toBe(Number(changeY.id));

      // Retention deletes only acknowledged composite ranges.
      const pruned = await pruneReplicationLog({ partitionKey: p.partitionKey });
      expect(pruned.skipped).toHaveLength(0);
      expect(pruned.pruned[0]?.deleted).toBeGreaterThan(0);
      const remaining = await adapterA.sql<{ count: string }[]>`
        select count(*)::text as count from replication_changes
         where partition_key = ${p.partitionKey} and table_name = 'mutes'
      `;
      expect(Number(remaining[0]!.count)).toBe(0);
    }, 60_000);

    it("rejects stale epochs and stale batches, replays idempotently, blocks competing replicators, and rolls back failed batch checkpoints", async () => {
      const p = await seed("checkpoint", 1);
      const seedRep = await replicatePartition(p.partitionKey, { force: true });
      expect(seedRep.caughtUp).toBe(true);

      // Create a new mute to obtain a fresh batch above the checkpoint.
      await adapterA.sql.begin(async (tx) => {
        await tx`select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                      set_config('chatmesh.writer_epoch', '1', true)`;
        await tx`insert into mutes (match_id, user_id) values (${p.matchId}::uuid, ${p.userA})`;
      });
      const rawChanges = await adapterA.sql<
        {
          id: string;
          xact_id: string;
          table_name: string;
          op: string;
          row_data: Record<string, unknown> | null;
          old_data: Record<string, unknown> | null;
        }[]
      >`
      select id::text as id, coalesce(xact_id::text::bigint, 0)::text as xact_id,
             table_name, op, row_data, old_data
        from replication_changes
       where partition_key = ${p.partitionKey} and table_name = 'mutes'
       order by id
    `;
      const batch: ReplicationChange[] = rawChanges.map((row) => ({
        id: Number(row.id),
        xid: Number(row.xact_id),
        tableName: row.table_name,
        op: row.op,
        rowData: row.row_data,
        oldData: row.old_data,
      }));
      const options = {
        partitionKey: p.partitionKey,
        sourceNodeId: nodeAId,
        sourceEpoch: 1,
      };

      // Stale epoch is rejected before touching rows.
      await expect(
        applyReplicationChanges(adapterB, batch, { ...options, sourceEpoch: 0 }),
      ).rejects.toThrow(/replication_stale_epoch/);

      // Two competing replicators apply the same batch concurrently; the target
      // advisory lock + transactional checkpoint makes one apply once.
      const [first, second] = await Promise.all([
        applyReplicationChanges(adapterB, batch, options),
        applyReplicationChanges(adapterB, batch, options),
      ]);
      const appliedCount = [first, second].filter((r) => r.applied > 0).length;
      const staleCount = [first, second].filter((r) => r.staleBatch).length;
      expect(appliedCount).toBe(1);
      expect(staleCount).toBe(1); // includes the already-checkpointed seed batch
      expect(await countOn(adapterB, "mutes", p.matchId)).toBe(1);
      const cp1 = await adapterB.sql<{ last_change_id: string }[]>`
      select last_change_id::text as last_change_id from replication_target_checkpoints
       where partition_key = ${p.partitionKey} and source_node_id = ${nodeAId}::uuid
    `;
      const cursor1 = Number(cp1[0]!.last_change_id);
      expect(cursor1).toBe(Math.max(...batch.map((c) => c.id)));

      // Exact replay of the applied batch is a stale batch with no new writes.
      const replay = await applyReplicationChanges(adapterB, batch, options);
      expect(replay.staleBatch).toBe(true);
      expect(replay.applied).toBe(0);
      expect(replay.checkpoint).toBe(cursor1);
      expect(await countOn(adapterB, "mutes", p.matchId)).toBe(1);

      // Transactional application: a failing later change rolls back both the
      // earlier row update and the checkpoint advance.
      await adapterA.sql.begin(async (tx) => {
        await tx`select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                      set_config('chatmesh.writer_epoch', '1', true)`;
        await tx`update messages set body = 'changed-before-failure'
                where match_id = ${p.matchId}::uuid and client_id = ${p.clientIds[0]!}`;
      });
      const messageChange = await adapterA.sql<
        {
          id: string;
          xact_id: string;
          table_name: string;
          op: string;
          row_data: Record<string, unknown> | null;
          old_data: Record<string, unknown> | null;
        }[]
      >`
      select id::text as id, coalesce(xact_id::text::bigint, 0)::text as xact_id,
             table_name, op, row_data, old_data
        from replication_changes
       where partition_key = ${p.partitionKey}
         and table_name = 'messages' and op = 'U'
       order by id desc limit 1
    `;
      const validChange: ReplicationChange = {
        id: Number(messageChange[0]!.id),
        xid: Number(messageChange[0]!.xact_id),
        tableName: messageChange[0]!.table_name,
        op: messageChange[0]!.op,
        rowData: messageChange[0]!.row_data,
        oldData: messageChange[0]!.old_data,
      };
      const badChange: ReplicationChange = {
        id: validChange.id + 1,
        xid: validChange.xid,
        tableName: "messages",
        op: "I",
        rowData: { id: "not-a-uuid" },
        oldData: null,
      };
      await expect(
        applyReplicationChanges(adapterB, [validChange, badChange], options),
      ).rejects.toThrow(/replication_apply_failed/);
      const cpAfterFailure = await adapterB.sql<{ last_change_id: string }[]>`
      select last_change_id::text as last_change_id from replication_target_checkpoints
       where partition_key = ${p.partitionKey} and source_node_id = ${nodeAId}::uuid
    `;
      expect(Number(cpAfterFailure[0]!.last_change_id)).toBe(cursor1);
      const targetBody = await adapterB.sql<{ body: string }[]>`
      select body from messages where match_id = ${p.matchId}::uuid and client_id = ${p.clientIds[0]!}
    `;
      expect(targetBody[0]!.body).not.toBe("changed-before-failure");

      // Normal replication now applies both the mute and the message update.
      const caught = await replicatePartition(p.partitionKey, { force: true });
      expect(caught.caughtUp).toBe(true);
      expect(await countOn(adapterB, "mutes", p.matchId)).toBe(1);
      const updatedBody = await adapterB.sql<{ body: string }[]>`
      select body from messages where match_id = ${p.matchId}::uuid and client_id = ${p.clientIds[0]!}
    `;
      expect(updatedBody[0]!.body).toBe("changed-before-failure");
    }, 60_000);

    it("reports backlog-aware caught_up: one full batch does not claim caught-up while changes remain", async () => {
      const p = await seed("backlog", 1);
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      await adapterA.sql.begin(async (tx) => {
        await tx`select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                      set_config('chatmesh.writer_epoch', '1', true)`;
        await tx`insert into outbox_events (id, conversation_id, topic, payload)
               select gen_random_uuid(), ${p.matchId}::uuid, 'backlog.test', '{}'::jsonb
                 from generate_series(1, 520)`;
      });
      // One batch of 500 leaves 20+ later changes unapplied: must not say caught_up.
      const partial = await replicatePartition(p.partitionKey, {
        force: true,
        maxBatches: 1,
      });
      expect(partial.caughtUp).toBe(false);
      expect(partial.pending).toBeGreaterThan(0);
      expect(partial.targets[0]!.caughtUp).toBe(false);
      const outboxOnB = await adapterB.sql<{ count: string }[]>`
      select count(*)::text as count from outbox_events
       where conversation_id = ${p.matchId}::uuid and topic = 'backlog.test'
    `;
      expect(Number(outboxOnB[0]!.count)).toBe(500);

      const complete = await replicatePartition(p.partitionKey, {
        force: true,
        maxBatches: 5,
      });
      expect(complete.caughtUp).toBe(true);
      const outboxOnBAfter = await adapterB.sql<{ count: string }[]>`
      select count(*)::text as count from outbox_events
       where conversation_id = ${p.matchId}::uuid and topic = 'backlog.test'
    `;
      expect(Number(outboxOnBAfter[0]!.count)).toBe(520);
    }, 60_000);

    it("supersedes a conflicting pending outbox dedupe hint on the target without failing replication", async () => {
      const p = await seed("outbox-dedupe", 1);
      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      const dedupeKey = `user:outbox-collision-${p.matchId}:sync`;
      // A standby may already hold a pending hint with the same recipient
      // dedupe key from another partition. Replicating the canonical writer
      // hint must supersede it instead of aborting the whole partition batch.
      const [existingTarget] = await adapterB.sql<{ id: string }[]>`
        insert into outbox_events (id, conversation_id, topic, payload, status, dedupe_key)
        values (gen_random_uuid(), ${p.matchId}::uuid, 'target.existing', '{}'::jsonb, 'pending', ${dedupeKey})
        returning id::text as id
      `;
      const [writerHint] = await adapterA.sql<{ id: string }[]>`
        with ctx as (
          select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                 set_config('chatmesh.writer_epoch', '1', true)
        )
        insert into outbox_events (id, conversation_id, topic, payload, status, dedupe_key)
        select gen_random_uuid(), ${p.matchId}::uuid, 'writer.canonical', '{}'::jsonb, 'pending', ${dedupeKey}
          from ctx
        returning id::text as id
      `;
      const replicated = await replicatePartition(p.partitionKey, { force: true });
      expect(replicated.caughtUp).toBe(true);
      expect(replicated.targets[0]?.error).toBeUndefined();
      const targetRows = await adapterB.sql<
        { id: string; topic: string; status: string; last_error: string | null }[]
      >`
        select id::text as id, topic, status, last_error
          from outbox_events where dedupe_key = ${dedupeKey} order by topic
      `;
      const superseded = targetRows.find((row) => row.id === existingTarget!.id);
      const canonical = targetRows.find((row) => row.id === writerHint!.id);
      expect(superseded?.status).toBe("published");
      expect(superseded?.last_error).toBe("superseded_by_replication");
      expect(canonical?.status).toBe("pending");
      expect(canonical?.topic).toBe("writer.canonical");
    }, 60_000);

    it("retains only acknowledged change-log rows after every required target checkpoint", async () => {
      const p = await seed("retention", 1);
      const before = await pruneReplicationLog({ partitionKey: p.partitionKey });
      expect(before.pruned).toHaveLength(0);
      expect(before.skipped[0]?.reason).toBe("targets_not_acknowledged");
      const retainedRows = await adapterA.sql<{ count: string }[]>`
      select count(*)::text as count from replication_changes where partition_key = ${p.partitionKey}
    `;
      expect(Number(retainedRows[0]!.count)).toBeGreaterThan(0);

      expect((await replicatePartition(p.partitionKey, { force: true })).caughtUp).toBe(
        true,
      );
      const acked = await adapterB.sql<{ last_change_id: string }[]>`
      select last_change_id::text as last_change_id from replication_target_checkpoints
       where partition_key = ${p.partitionKey} and source_node_id = ${nodeAId}::uuid
    `;
      const ackedCursor = Number(acked[0]!.last_change_id);
      // Add one more unacknowledged change after the checkpoint.
      await adapterA.sql.begin(async (tx) => {
        await tx`select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                      set_config('chatmesh.writer_epoch', '1', true)`;
        await tx`insert into mutes (match_id, user_id) values (${p.matchId}::uuid, ${p.userA})`;
      });
      const pruned = await pruneReplicationLog({ partitionKey: p.partitionKey });
      expect(pruned.skipped).toHaveLength(0);
      expect(pruned.pruned[0]?.deleted).toBeGreaterThan(0);
      const remaining = await adapterA.sql<{ id: string }[]>`
      select id::text as id from replication_changes where partition_key = ${p.partitionKey}
    `;
      expect(remaining.length).toBe(1);
      expect(Number(remaining[0]!.id)).toBeGreaterThan(ackedCursor);
    }, 60_000);

    it("backs off an exhausted/unreachable target without a retry storm and recovers when it returns", async () => {
      const p = await seed("backoff", 1);
      await replicatePartition(p.partitionKey, { force: true });

      // Make target B unreachable (invalid port) and refresh the registry context.
      // Always restore the environment and mesh context, even on assertion
      // failure, so later tests cannot inherit a broken target (B106).
      try {
        process.env.CHATMESH_DB_NODE_2_URL =
          "postgres://cwm@127.0.0.1:1/cwm_rep_unreachable";
        await resetAppMeshForTests();
        await useContext();
        await adapterA.sql.begin(async (tx) => {
          await tx`select set_config('chatmesh.partition_key', ${p.partitionKey}, true),
                        set_config('chatmesh.writer_epoch', '1', true)`;
          await tx`insert into mutes (match_id, user_id) values (${p.matchId}::uuid, ${p.userA})`;
        });
        const failed = await replicatePartition(p.partitionKey, { force: true });
        expect(failed.caughtUp).toBe(false);
        expect(failed.targets[0]!.error).toBeDefined();
        expect(failed.targets[0]!.backoff?.state).toBe("backoff");
        expect(failed.targets[0]!.backoff?.attempts).toBe(1);

        const control = getDb();
        const scheduleAfterFailure = await control
          .select()
          .from(replicationSchedule)
          .where(inArray(replicationSchedule.partitionKey, [p.partitionKey]));
        expect(scheduleAfterFailure[0]?.attempts).toBe(1);

        // Immediate second pass sees the durable backoff and makes no new attempt.
        const deferred = await replicatePartition(p.partitionKey);
        expect(deferred.targets[0]!.deferred).toBe(true);
        expect(deferred.targets[0]!.error).toBe("backoff_active");
        expect(deferred.caughtUp).toBe(false);
        const scheduleAfterDeferred = await control
          .select()
          .from(replicationSchedule)
          .where(inArray(replicationSchedule.partitionKey, [p.partitionKey]));
        expect(scheduleAfterDeferred[0]?.attempts).toBe(1);

        // Target returns: forced recovery catches up and resets the schedule.
        process.env.CHATMESH_DB_NODE_2_URL = bUrl;
        await resetAppMeshForTests();
        await useContext();
        const recovered = await replicatePartition(p.partitionKey, { force: true });
        expect(recovered.caughtUp).toBe(true);
        expect(recovered.targets[0]!.error).toBeUndefined();
        expect(await countOn(adapterB, "mutes", p.matchId)).toBe(1);
        const scheduleAfterRecovery = await control
          .select()
          .from(replicationSchedule)
          .where(inArray(replicationSchedule.partitionKey, [p.partitionKey]));
        expect(scheduleAfterRecovery[0]?.attempts).toBe(0);
        expect(scheduleAfterRecovery[0]?.state).toBe("idle");
      } finally {
        process.env.CHATMESH_DB_NODE_2_URL = bUrl;
        await resetAppMeshForTests();
        await useContext();
      }
    }, 60_000);
  },
);
