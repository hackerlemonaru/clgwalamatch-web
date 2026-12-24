import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { eq, inArray } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import {
  databasePlacements,
  inboxProjections,
  matches,
  partitionTransfers,
  providerNodes,
  realtimeSessions,
  sessions,
  users,
} from "@/lib/db/schema";
import { appendMessage, ensureConversation } from "@/lib/chatmesh/core/chat";
import {
  DatabaseMesh,
  DatabaseNodeAdapter,
  applyMigrationsToUrl,
} from "@/lib/chatmesh/dbmesh";
import { withWriterContext } from "@/lib/chatmesh/dbmesh/context";

const suffix = randomUUID().slice(0, 8);
const DB_A = `cwm_mesh_a_${suffix}`;
const DB_B = `cwm_mesh_b_${suffix}`;

function replaceDbName(baseUrl: string, name: string): string {
  if (!baseUrl) return "";
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.skipIf(!hasDb)(
  "DatabaseMesh ownership transfer and recovery (isolated PostgreSQL)",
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
            name: `mesh-node-a-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 100,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `mesh:a:${suffix}`,
            config: {},
          },
          {
            kind: "laptop-pg",
            name: `mesh-node-b-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 90,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `mesh:b:${suffix}`,
            config: {},
          },
        ])
        .returning();
      nodeAId = inserted[0]!.id;
      nodeBId = inserted[1]!.id;
      createdNodes.push(nodeAId, nodeBId);
      // Adapter ids equal the registry node ids used in database_placements.
      adapterA = new DatabaseNodeAdapter({
        id: nodeAId,
        name: "mesh-a",
        url: aUrl,
        maxPool: 4,
      });
      adapterB = new DatabaseNodeAdapter({
        id: nodeBId,
        name: "mesh-b",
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

    async function appendOn(
      adapter: DatabaseNodeAdapter,
      epoch: number,
      partitionKey: string,
      input: { matchId: string; senderId: string; clientId: string; body: string },
    ) {
      return withWriterContext({ partitionKey, epoch }, () =>
        adapter.db.transaction((tx) => appendMessage(tx, { ...input, kind: "text" })),
      );
    }

    it("fences, verifies, promotes, rejects pre-transfer writers, and recovers the old node without split-brain", async () => {
      const u1 = `mesh-u1-${suffix}`;
      const u2 = `mesh-u2-${suffix}`;
      await adapterA.db.insert(users).values([
        {
          id: u1,
          name: "Mesh One",
          email: `${u1}@test.invalid`,
          ageVerifiedAt: new Date(),
        },
        {
          id: u2,
          name: "Mesh Two",
          email: `${u2}@test.invalid`,
          ageVerifiedAt: new Date(),
        },
      ]);
      const [match] = await adapterA.db
        .insert(matches)
        .values({ userA: u1 < u2 ? u1 : u2, userB: u1 < u2 ? u2 : u1 })
        .returning({ id: matches.id });
      const matchId = match!.id;
      const partitionKey = DatabaseMesh.partitionForConversation(matchId);
      createdPartitions.push(partitionKey);

      await mesh.ensurePlacement(partitionKey, nodeAId, 1);
      await adapterA.setFenceEpoch(partitionKey, 1, "test:init");
      await adapterA.db.transaction((tx) =>
        ensureConversation(tx, {
          matchId,
          userA: u1 < u2 ? u1 : u2,
          userB: u1 < u2 ? u2 : u1,
        }),
      );

      const acknowledged: string[] = [];
      for (let i = 1; i <= 100; i += 1) {
        const clientId = `mesh-msg-${i}-${suffix}`;
        const result = await mesh.runOnWriter(partitionKey, (db) =>
          db.transaction((tx) =>
            appendMessage(tx, {
              matchId,
              senderId: u1,
              clientId,
              body: `message ${i}`,
              kind: "text",
            }),
          ),
        );
        expect(result.status).toBe("created");
        acknowledged.push(clientId);
      }

      const beforeRows = await adapterA.sql<{ seq: string; client_id: string }[]>`
      select sequence::text as seq, client_id from messages
      where match_id = ${matchId} order by messages.sequence
    `;
      expect(beforeRows).toHaveLength(100);
      expect(beforeRows.map((row) => Number(row.seq))).toEqual(
        Array.from({ length: 100 }, (_, i) => i + 1),
      );

      // B56: a transaction that started and acquired the writer fence share-lock
      // before the transfer blocks fencing until it commits, so it can never
      // commit conflicting data after ownership transfer.
      const preTransfer = await adapterA.sql.reserve();
      await preTransfer.unsafe("begin");
      await preTransfer`select chatmesh_assert_writer_epoch(${partitionKey}, ${1}::bigint)`;
      await preTransfer`update users set name = name where id = ${u1}`;

      let transferSettled = false;
      const oldWriterAttempts: { clientId: string; rejected: boolean }[] = [];
      const pendingClientId = `mesh-pending-${suffix}`;
      let pendingAttemptRejected = false;
      const transferPromise = mesh
        .transferOwnership({
          partitionKey,
          toNodeId: nodeBId,
          actor: "test-operator",
          onAfterFence: async () => {
            // Old writer must be fenced: the placement still names A, but A's
            // fence epoch is already higher, so the write transaction fails.
            await expect(
              mesh.runOnWriter(partitionKey, (db) =>
                db.transaction((tx) =>
                  appendMessage(tx, {
                    matchId,
                    senderId: u1,
                    clientId: `mesh-during-fence-${suffix}`,
                    body: "must not be accepted after fence",
                    kind: "text",
                  }),
                ),
              ),
            ).rejects.toThrow(/epoch|writer/i);
            oldWriterAttempts.push({
              clientId: `mesh-during-fence-${suffix}`,
              rejected: true,
            });
            // Pending operation: not acknowledged now; retried after promotion.
            const pending = await mesh
              .runOnWriter(partitionKey, (db) =>
                db.transaction((tx) =>
                  appendMessage(tx, {
                    matchId,
                    senderId: u1,
                    clientId: pendingClientId,
                    body: "pending operation resumed after cutover",
                    kind: "text",
                  }),
                ),
              )
              .then(
                () => false,
                () => true,
              );
            pendingAttemptRejected = pending;
          },
        })
        .finally(() => {
          transferSettled = true;
        });

      // While the pre-transfer transaction holds FOR SHARE, the source fence
      // cannot advance and the transfer must stay pending.
      await sleep(200);
      expect(transferSettled).toBe(false);
      expect(await adapterA.readFenceEpoch(partitionKey)).toBe(1);

      // Commit the pre-transfer transaction. It finishes before ownership moves.
      await preTransfer.unsafe("commit");
      preTransfer.release();
      const transfer = await transferPromise;
      expect(transfer.state).toBe("completed");
      expect(transfer.fromEpoch).toBe(1);
      expect(transfer.toEpoch).toBe(2);
      expect(transfer.checksums).toBeGreaterThan(10);
      expect(pendingAttemptRejected).toBe(true);
      expect(oldWriterAttempts).toEqual([
        { clientId: `mesh-during-fence-${suffix}`, rejected: true },
      ]);

      // Placement now points at B with epoch 2. Retried pending operation gets
      // the next contiguous sequence with no duplicate clientIds.
      const placementAfter = await mesh.getPlacement(partitionKey);
      expect(placementAfter?.writerNodeId).toBe(nodeBId);
      expect(placementAfter?.ownershipEpoch).toBe(2);

      const retried = await mesh.runOnWriter(partitionKey, (db) =>
        db.transaction((tx) =>
          appendMessage(tx, {
            matchId,
            senderId: u1,
            clientId: pendingClientId,
            body: "pending operation resumed after cutover",
            kind: "text",
          }),
        ),
      );
      expect(retried.status).toBe("created");
      if (retried.status === "created") {
        expect(retried.message.sequence).toBe(101);
      }

      // Database A cannot accept conflicting writes with the old epoch, nor
      // with the new placement epoch (it was post-fenced to epoch 3).
      await expect(
        appendOn(adapterA, 1, partitionKey, {
          matchId,
          senderId: u1,
          clientId: `mesh-old-epoch-${suffix}`,
          body: "conflict on old writer epoch 1",
        }),
      ).rejects.toThrow(/epoch|writer/i);
      await expect(
        appendOn(adapterA, 2, partitionKey, {
          matchId,
          senderId: u1,
          clientId: `mesh-old-epoch-${suffix}-2`,
          body: "conflict on old writer epoch 2",
        }),
      ).rejects.toThrow(/epoch|writer/i);
      await expect(adapterA.setFenceEpoch(partitionKey, 2, "attacker")).rejects.toThrow(
        /epoch_not_advanced/,
      );
      const aAfterReject = await adapterA.sql<{ count: string }[]>`
      select count(*)::text as count from messages where match_id = ${matchId}
    `;
      expect(Number(aAfterReject[0]!.count)).toBe(100);

      // B has all 100 historical + 1 resumed message, contiguous and unique.
      const bRows = await adapterB.sql<{ seq: string; client_id: string }[]>`
      select sequence::text as seq, client_id from messages
      where match_id = ${matchId} order by messages.sequence
    `;
      expect(bRows).toHaveLength(101);
      expect(bRows.map((row) => Number(row.seq))).toEqual(
        Array.from({ length: 101 }, (_, i) => i + 1),
      );
      expect(new Set(bRows.map((row) => row.client_id)).size).toBe(101);
      for (const clientId of acknowledged) {
        expect(bRows.some((row) => row.client_id === clientId)).toBe(true);
      }

      // Recover Database A without split-brain: transfer ownership back to A.
      // A is re-synced from B, fenced/promoted at epoch 4, and B is post-fenced.
      const recover = await mesh.transferOwnership({
        partitionKey,
        toNodeId: nodeAId,
        actor: "test-operator",
      });
      expect(recover.state).toBe("completed");
      expect(recover.toEpoch).toBe(4);
      const placementRecovered = await mesh.getPlacement(partitionKey);
      expect(placementRecovered?.writerNodeId).toBe(nodeAId);
      expect(placementRecovered?.ownershipEpoch).toBe(4);

      const finalOnA = await mesh.runOnWriter(partitionKey, (db) =>
        db.transaction((tx) =>
          appendMessage(tx, {
            matchId,
            senderId: u2,
            clientId: `mesh-after-recovery-${suffix}`,
            body: "after A recovery",
            kind: "text",
          }),
        ),
      );
      expect(finalOnA.status).toBe("created");
      if (finalOnA.status === "created") expect(finalOnA.message.sequence).toBe(102);

      // B (old writer) rejects epoch 4 and cannot advance its fence to 4.
      await expect(
        appendOn(adapterB, 4, partitionKey, {
          matchId,
          senderId: u1,
          clientId: `mesh-after-recovery-${suffix}`,
          body: "conflicting write on B after recovery",
        }),
      ).rejects.toThrow(/epoch|writer/i);
      await expect(adapterB.setFenceEpoch(partitionKey, 4, "attacker")).rejects.toThrow(
        /epoch_not_advanced/,
      );
      const bCount = await adapterB.sql<{ count: string }[]>`
      select count(*)::text as count from messages where match_id = ${matchId}
    `;
      expect(Number(bCount[0]!.count)).toBe(101);
      const aRows = await adapterA.sql<{ seq: string; client_id: string }[]>`
      select sequence::text as seq, client_id from messages
      where match_id = ${matchId} order by messages.sequence
    `;
      expect(aRows).toHaveLength(102);
      expect(new Set(aRows.map((row) => row.client_id)).size).toBe(102);

      // Cross-partition inbox projection: second conversation lives on B.
      const partitionB = DatabaseMesh.partitionForConversation(randomUUID());
      const u3 = `mesh-u3-${suffix}`;
      await adapterB.db.insert(users).values({
        id: u3,
        name: "Mesh Three",
        email: `${u3}@test.invalid`,
        ageVerifiedAt: new Date(),
      });
      const [match2] = await adapterB.db
        .insert(matches)
        .values({ userA: u1 < u3 ? u1 : u3, userB: u1 < u3 ? u3 : u1 })
        .returning({ id: matches.id });
      const match2Id = match2!.id;
      createdPartitions.push(partitionB);
      await mesh.ensurePlacement(partitionB, nodeBId, 1);
      await adapterB.setFenceEpoch(partitionB, 1, "test:init");
      await adapterB.db.transaction((tx) =>
        ensureConversation(tx, {
          matchId: match2Id,
          userA: u1 < u3 ? u1 : u3,
          userB: u1 < u3 ? u3 : u1,
        }),
      );
      const cross = await mesh.runOnWriter(partitionB, (db) =>
        db.transaction((tx) =>
          appendMessage(tx, {
            matchId: match2Id,
            senderId: u3,
            clientId: `mesh-cross-${suffix}`,
            body: "cross partition inbox message",
            kind: "text",
          }),
        ),
      );
      expect(cross.status).toBe("created");
      const projected = await mesh.rebuildInboxProjection(u1);
      expect(projected).toHaveLength(2);
      expect(new Set(projected.map((row) => row.matchId))).toEqual(
        new Set([matchId, match2Id]),
      );
      const projectionRows = await getDb()
        .select()
        .from(inboxProjections)
        .where(eq(inboxProjections.userId, u1));
      expect(projectionRows).toHaveLength(2);
      await getDb().delete(inboxProjections).where(eq(inboxProjections.userId, u1));

      // Cross-partition account deletion and revocation.
      const authSessionA = `mesh-sess-a-${suffix}`;
      const authSessionB = `mesh-sess-b-${suffix}`;
      await adapterA.db.insert(sessions).values({
        id: authSessionA,
        userId: u1,
        token: `token-a-${suffix}`,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      await adapterB.db.insert(sessions).values({
        id: authSessionB,
        userId: u1,
        token: `token-b-${suffix}`,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      await adapterA.db.insert(realtimeSessions).values({
        userId: u1,
        providerKind: "laptop-gateway",
        connectionId: `mesh-conn-a-${suffix}`,
        channels: [],
        state: "active",
        expiresAt: new Date(Date.now() + 3600_000),
      });
      await adapterB.db.insert(realtimeSessions).values({
        userId: u1,
        providerKind: "laptop-gateway",
        connectionId: `mesh-conn-b-${suffix}`,
        channels: [],
        state: "active",
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const deletion = await mesh.deleteAccountEverywhere(u1);
      expect(deletion.ok).toBe(true);
      for (const node of deletion.nodes) {
        expect(node.ok).toBe(true);
        expect(node.revokedLeases).toBe(1);
        expect(node.deletedSessions).toBe(1);
      }
      for (const adapter of [adapterA, adapterB]) {
        const revoked = await adapter.sql<{ state: string }[]>`
        select state from realtime_sessions where user_id = ${u1}
      `;
        expect(revoked.every((row) => row.state === "revoked")).toBe(true);
        const remaining = await adapter.sql<{ count: string }[]>`
        select count(*)::text as count from sessions where user_id = ${u1}
      `;
        expect(Number(remaining[0]!.count)).toBe(0);
        const deletedUser = await adapter.sql<{ deleted_at: Date | null }[]>`
        select deleted_at from users where id = ${u1}
      `;
        expect(deletedUser[0]?.deleted_at).not.toBeNull();
      }
      const transfers = await mesh.recentTransfers(partitionKey);
      expect(transfers.length).toBe(2);
      expect(transfers.every((row) => row.state === "completed")).toBe(true);
    }, 120_000);
  },
);
