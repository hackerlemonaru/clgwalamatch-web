import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { inArray } from "drizzle-orm";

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
  users,
} from "@/lib/db/schema";
import { appendMessage, ensureConversation } from "@/lib/chatmesh/core/chat";
import {
  DatabaseMesh,
  DatabaseNodeAdapter,
  applyMigrationsToUrl,
  assertExclusiveRestoreAllowed,
} from "@/lib/chatmesh/dbmesh";
import { withWriterContext } from "@/lib/chatmesh/dbmesh/context";

const suffix = randomUUID().slice(0, 8);
const DB_A = `cwm_pt_a_${suffix}`;
const DB_B = `cwm_pt_b_${suffix}`;

function replaceDbName(baseUrl: string, name: string): string {
  if (!baseUrl) return "";
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!hasDb)(
  "B73 partition-scoped migration (two partitions per database)",
  () => {
    const adminUrl = replaceDbName(TEST_DB, "postgres");
    const aUrl = replaceDbName(TEST_DB, DB_A);
    const bUrl = replaceDbName(TEST_DB, DB_B);
    const createdNodes: string[] = [];
    const createdPartitions: string[] = [];
    let mesh: DatabaseMesh;
    let adapterA: DatabaseNodeAdapter;
    let adapterB: DatabaseNodeAdapter;
    let nodeAId = "";
    let nodeBId = "";

    type Seeded = {
      partitionKey: string;
      matchId: string;
      userA: string;
      userB: string;
      clientIds: string[];
    };

    beforeAll(async () => {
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
            name: `pt-node-a-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 100,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `pt:a:${suffix}`,
            config: {},
          },
          {
            kind: "laptop-pg",
            name: `pt-node-b-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 90,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `pt:b:${suffix}`,
            config: {},
          },
        ])
        .returning();
      nodeAId = inserted[0]!.id;
      nodeBId = inserted[1]!.id;
      createdNodes.push(nodeAId, nodeBId);
      adapterA = new DatabaseNodeAdapter({
        id: nodeAId,
        name: "pt-a",
        url: aUrl,
        maxPool: 4,
      });
      adapterB = new DatabaseNodeAdapter({
        id: nodeBId,
        name: "pt-b",
        url: bUrl,
        maxPool: 4,
      });
      mesh = new DatabaseMesh({ controlDb: control, nodes: [adapterA, adapterB] });
    }, 120_000);

    afterAll(async () => {
      await adapterA?.close();
      await adapterB?.close();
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
          .delete(databasePlacements)
          .where(inArray(databasePlacements.partitionKey, createdPartitions));
      }
      const admin = postgres(adminUrl, { max: 1 });
      await admin.unsafe(`drop database if exists "${DB_A}" with (force)`);
      await admin.unsafe(`drop database if exists "${DB_B}" with (force)`);
      await admin.end();
    }, 60_000);

    async function seedPartition(
      adapter: DatabaseNodeAdapter,
      nodeId: string,
      tag: string,
      messages: number,
    ): Promise<Seeded> {
      const userA = `pt-a-${tag}-${suffix}`;
      const userB = `pt-b-${tag}-${suffix}`;
      await adapter.db.insert(users).values([
        {
          id: userA,
          name: `PT A ${tag}`,
          email: `${userA}@test.invalid`,
          ageVerifiedAt: new Date(),
        },
        {
          id: userB,
          name: `PT B ${tag}`,
          email: `${userB}@test.invalid`,
          ageVerifiedAt: new Date(),
        },
      ]);
      let matchId = "";
      let partitionKey = "";
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const [match] = await adapter.db
          .insert(matches)
          .values({ userA, userB })
          .returning({ id: matches.id });
        matchId = match!.id;
        partitionKey = DatabaseMesh.partitionForConversation(matchId);
        if (!createdPartitions.includes(partitionKey)) break;
        await adapter.sql`delete from matches where id = ${matchId}::uuid`;
      }
      expect(createdPartitions).not.toContain(partitionKey);
      createdPartitions.push(partitionKey);
      await mesh.ensurePlacement(partitionKey, nodeId, 1);
      await adapter.setFenceEpoch(partitionKey, 1, `pt:init:${tag}`);
      await adapter.db.transaction((tx) =>
        ensureConversation(tx, { matchId, userA, userB }),
      );
      const clientIds: string[] = [];
      for (let i = 1; i <= messages; i += 1) {
        const clientId = `pt-${tag}-msg-${i}-${suffix}`;
        const result = await mesh.runOnWriter(partitionKey, (db) =>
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
        expect(result.status).toBe("created");
        clientIds.push(clientId);
      }
      return { partitionKey, matchId, userA, userB, clientIds };
    }

    async function appendTo(
      adapter: DatabaseNodeAdapter,
      epoch: number,
      seeded: Seeded,
      clientId: string,
    ) {
      return withWriterContext({ partitionKey: seeded.partitionKey, epoch }, () =>
        adapter.db.transaction((tx) =>
          appendMessage(tx, {
            matchId: seeded.matchId,
            senderId: seeded.userA,
            clientId,
            body: `during migration ${clientId}`,
            kind: "text",
          }),
        ),
      );
    }

    async function messageClientIds(adapter: DatabaseNodeAdapter, matchId: string) {
      const rows = await adapter.sql<{ client_id: string }[]>`
      select client_id from messages where match_id = ${matchId}::uuid order by sequence
    `;
      return rows.map((row) => row.client_id);
    }

    async function stagingCount(adapter: DatabaseNodeAdapter, partitionKey: string) {
      const rows = await adapter.sql<{ count: string }[]>`
      select count(*)::text as count from partition_transfer_staging
       where partition_key = ${partitionKey}
    `;
      return Number(rows[0]!.count);
    }

    it("moves only the intended partition, preserves unrelated data across failures/rollback/retry, and rejects unsafe whole-db restore", async () => {
      // Two partitions on A, two unrelated partitions on B.
      const a1 = await seedPartition(adapterA, nodeAId, "a1", 4);
      const a2 = await seedPartition(adapterA, nodeAId, "a2", 3);
      const b1 = await seedPartition(adapterB, nodeBId, "b1", 3);
      const b2 = await seedPartition(adapterB, nodeBId, "b2", 3);

      // Failure injected during copying: source is fenced, target untouched,
      // writes pause, then rollback resumes at a higher epoch.
      await expect(
        mesh.transferOwnership({
          partitionKey: a1.partitionKey,
          toNodeId: nodeBId,
          actor: "operator",
          onDuringCopy: (table) => {
            if (table === "messages") throw new Error("injected_copy_failure");
          },
        }),
      ).rejects.toThrow(/mesh_transfer_failed:sync/);
      expect((await mesh.getPlacement(a1.partitionKey))?.migrationState).toBe("rollback");
      await expect(
        mesh.runOnWriter(a1.partitionKey, (db) =>
          db.transaction((tx) =>
            appendMessage(tx, {
              matchId: a1.matchId,
              senderId: a1.userA,
              clientId: `pt-a1-paused-${suffix}`,
              body: "must pause",
              kind: "text",
            }),
          ),
        ),
      ).rejects.toThrow(/mesh_writer_paused_fenced/);
      // Target still owns only its own two partitions; nothing imported.
      expect(await messageClientIds(adapterB, b1.matchId)).toEqual(b1.clientIds);
      expect(await messageClientIds(adapterB, b2.matchId)).toEqual(b2.clientIds);
      // Partial staging belongs only to this partition; unrelated target
      // partitions never enter staging, and rollback clears it.
      expect(await stagingCount(adapterB, a1.partitionKey)).toBeGreaterThan(0);
      expect(await stagingCount(adapterB, b1.partitionKey)).toBe(0);
      expect(await stagingCount(adapterB, b2.partitionKey)).toBe(0);

      const rolledBack = await mesh.rollbackTransfer({
        partitionKey: a1.partitionKey,
        actor: "operator",
      });
      expect(rolledBack.writerNodeId).toBe(nodeAId);
      expect(rolledBack.ownershipEpoch).toBeGreaterThan(2);
      // Staging for the failed copy is cleaned up by rollback/retry.
      expect(await stagingCount(adapterB, a1.partitionKey)).toBe(0);

      // Source partition is intact after copy failure; pending write resumes.
      expect(await messageClientIds(adapterA, a1.matchId)).toEqual(a1.clientIds);
      const resumed = await appendTo(
        adapterA,
        rolledBack.ownershipEpoch,
        a1,
        `pt-a1-resumed-${suffix}`,
      );
      expect(resumed.status).toBe("created");
      a1.clientIds.push(`pt-a1-resumed-${suffix}`);

      // Retry the transfer A -> B. Writes continue to unrelated partitions on
      // both databases while the copy is in progress.
      const during = {
        a2: `pt-a2-during-${suffix}`,
        b1: `pt-b1-during-${suffix}`,
        b2: `pt-b2-during-${suffix}`,
      };
      let unrelatedWritesDone = false;
      let pausedAttemptRejected = false;
      const transfer = await mesh.transferOwnership({
        partitionKey: a1.partitionKey,
        toNodeId: nodeBId,
        actor: "operator",
        onDuringCopy: async (table) => {
          if (table !== "messages" || unrelatedWritesDone) return;
          unrelatedWritesDone = true;
          const pA2 = await mesh.getPlacement(a2.partitionKey);
          const pB1 = await mesh.getPlacement(b1.partitionKey);
          const pB2 = await mesh.getPlacement(b2.partitionKey);
          expect(
            (await appendTo(adapterA, pA2!.ownershipEpoch, a2, during.a2)).status,
          ).toBe("created");
          expect(
            (await appendTo(adapterB, pB1!.ownershipEpoch, b1, during.b1)).status,
          ).toBe("created");
          expect(
            (await appendTo(adapterB, pB2!.ownershipEpoch, b2, during.b2)).status,
          ).toBe("created");
          // Writing to the partition being transferred is paused.
          pausedAttemptRejected = await mesh
            .runOnWriter(a1.partitionKey, (db) =>
              db.transaction((tx) =>
                appendMessage(tx, {
                  matchId: a1.matchId,
                  senderId: a1.userA,
                  clientId: `pt-a1-wrong-window-${suffix}`,
                  body: "must not write during cutover",
                  kind: "text",
                }),
              ),
            )
            .then(
              () => false,
              () => true,
            );
        },
      });
      expect(transfer.state).toBe("completed");
      expect(transfer.checksums).toBeGreaterThan(10);
      expect(unrelatedWritesDone).toBe(true);
      expect(pausedAttemptRejected).toBe(true);

      const afterA1 = await messageClientIds(adapterB, a1.matchId);
      expect(afterA1).toHaveLength(a1.clientIds.length);
      expect(afterA1).toEqual(a1.clientIds);
      expect(new Set(afterA1).size).toBe(afterA1.length);
      expect(await stagingCount(adapterB, a1.partitionKey)).toBe(0);
      expect(await stagingCount(adapterA, a1.partitionKey)).toBe(0);
      const placementAfter = await mesh.getPlacement(a1.partitionKey);
      expect(placementAfter?.writerNodeId).toBe(nodeBId);
      expect(placementAfter?.ownershipEpoch).toBe(transfer.toEpoch);

      // All unrelated partitions remain exactly intact (no truncate / cross-talk).
      expect(await messageClientIds(adapterA, a2.matchId)).toEqual([
        ...a2.clientIds,
        during.a2,
      ]);
      expect(await messageClientIds(adapterB, b1.matchId)).toEqual([
        ...b1.clientIds,
        during.b1,
      ]);
      expect(await messageClientIds(adapterB, b2.matchId)).toEqual([
        ...b2.clientIds,
        during.b2,
      ]);
      expect(await messageClientIds(adapterA, b1.matchId)).toEqual([]);
      expect(await messageClientIds(adapterB, a2.matchId)).toEqual([]);
      const aOtherUsers = await adapterA.sql<{ count: string }[]>`
      select count(*)::text as count from users where id = ${b1.userA} or id = ${b2.userA}
    `;
      expect(Number(aOtherUsers[0]!.count)).toBe(0);

      // Failure injected during promotion on a different one-partition transfer
      // B -> A: transaction rollback must leave both sides' data intact.
      let importFailOnce = true;
      await expect(
        mesh.transferOwnership({
          partitionKey: b1.partitionKey,
          toNodeId: nodeAId,
          actor: "operator",
          onDuringImport: () => {
            if (!importFailOnce) return;
            importFailOnce = false;
            throw new Error("injected_promotion_failure");
          },
        }),
      ).rejects.toThrow(/mesh_transfer_failed:promote_data/);
      const failedPromotion = await mesh.getPlacement(b1.partitionKey);
      expect(failedPromotion?.migrationState).toBe("rollback");
      // Source B still has its exact messages after transaction rollback; A has
      // no partial partition rows, and A's existing partitions are intact.
      expect(await messageClientIds(adapterB, b1.matchId)).toEqual([
        ...b1.clientIds,
        during.b1,
      ]);
      expect(await messageClientIds(adapterA, b1.matchId)).toEqual([]);
      expect(await messageClientIds(adapterA, a2.matchId)).toEqual([
        ...a2.clientIds,
        during.a2,
      ]);
      expect(await messageClientIds(adapterB, a1.matchId)).toEqual(afterA1);
      expect(await messageClientIds(adapterB, b2.matchId)).toEqual([
        ...b2.clientIds,
        during.b2,
      ]);

      // Roll back B1 to B, then repeat the transfer successfully B -> A.
      const b1Rollback = await mesh.rollbackTransfer({
        partitionKey: b1.partitionKey,
        actor: "operator",
      });
      expect(b1Rollback.writerNodeId).toBe(nodeBId);
      const b1Retry = await mesh.transferOwnership({
        partitionKey: b1.partitionKey,
        toNodeId: nodeAId,
        actor: "operator",
      });
      expect(b1Retry.state).toBe("completed");
      expect(b1Retry.toEpoch).toBeGreaterThan(b1Rollback.ownershipEpoch);
      expect(await messageClientIds(adapterA, b1.matchId)).toEqual([
        ...b1.clientIds,
        during.b1,
      ]);
      // The other three partitions remain intact after the second move.
      expect(await messageClientIds(adapterA, a2.matchId)).toEqual([
        ...a2.clientIds,
        during.a2,
      ]);
      expect(await messageClientIds(adapterB, a1.matchId)).toEqual(afterA1);
      expect(await messageClientIds(adapterB, b2.matchId)).toEqual([
        ...b2.clientIds,
        during.b2,
      ]);

      // Whole-database restore is separately guarded.
      expect(() =>
        assertExclusiveRestoreAllowed({
          targetUrl: bUrl,
          confirmedExclusiveTarget: false,
          allowlistHosts: ["127.0.0.1"],
        }),
      ).toThrow(/exclusive_target_confirmation/);
      expect(() =>
        assertExclusiveRestoreAllowed({
          targetUrl: bUrl,
          confirmedExclusiveTarget: true,
          allowlistHosts: ["127.0.0.1"],
          placementCountForTarget: 2,
        }),
      ).toThrow(/still_owns_placements/);
      expect(() =>
        assertExclusiveRestoreAllowed({
          targetUrl: "postgres://u@prod.example.invalid/db",
          confirmedExclusiveTarget: true,
          allowlistHosts: ["prod.example.invalid"],
        }),
      ).toThrow(/production_target_rejected/);
      expect(() =>
        assertExclusiveRestoreAllowed({
          targetUrl: bUrl,
          confirmedExclusiveTarget: true,
          allowlistHosts: ["127.0.0.1"],
        }),
      ).not.toThrow();
    }, 120_000);
  },
);
