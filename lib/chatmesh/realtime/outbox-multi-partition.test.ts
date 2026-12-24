import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { eq, inArray, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import { databasePlacements, matches, providerNodes, users } from "@/lib/db/schema";
import {
  appendMessage,
  ensureConversation,
  syncConversation,
} from "@/lib/chatmesh/core/chat";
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

const suffix = randomUUID().slice(0, 8);
const DB_A = `cwm_obx_a_${suffix}`;
const DB_B = `cwm_obx_b_${suffix}`;

function replaceDbName(baseUrl: string, name: string): string {
  if (!baseUrl) return "";
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!hasDb)(
  "outbox coalescing across conversations and database partitions",
  () => {
    const adminUrl = replaceDbName(TEST_DB, "postgres");
    const aUrl = replaceDbName(TEST_DB, DB_A);
    const bUrl = replaceDbName(TEST_DB, DB_B);
    const createdNodes: string[] = [];
    const createdPartitions: string[] = [];
    const recipient = `obx-r-${suffix}`;
    const unrelated = `obx-u-${suffix}`;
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

    async function pickPartition(): Promise<string> {
      for (let attempt = 0; attempt < 256; attempt += 1) {
        const matchId = randomUUID();
        const partitionKey = DatabaseMesh.partitionForConversation(matchId);
        if (createdPartitions.includes(partitionKey)) continue;
        const [existing] = await getDb()
          .select({ key: databasePlacements.partitionKey })
          .from(databasePlacements)
          .where(eq(databasePlacements.partitionKey, partitionKey))
          .limit(1);
        if (existing) continue;
        createdPartitions.push(partitionKey);
        return partitionKey;
      }
      throw new Error("could not allocate unique test partition");
    }

    async function seedConversation(input: {
      partitionKey: string;
      nodeId: string;
      adapter: DatabaseNodeAdapter;
      tag: string;
      senderId?: string;
      recipientId?: string;
      messages: number;
    }) {
      const matchId = randomUUID();
      const senderId = input.senderId ?? `${input.tag}-sender-${suffix}`;
      const recipientId = input.recipientId ?? recipient;
      const [userA, userB] =
        recipientId < senderId ? [recipientId, senderId] : [senderId, recipientId];
      await mesh.ensurePlacement(input.partitionKey, input.nodeId, 1);
      await input.adapter.setFenceEpoch(input.partitionKey, 1, `obx:init:${input.tag}`, {
        fencingToken: `obx-token-${input.tag}-${suffix}`,
      });
      await withWriterContext({ partitionKey: input.partitionKey, epoch: 1 }, () =>
        input.adapter.db.transaction(async (tx) => {
          await tx.execute(sql`
            select set_config('chatmesh.partition_key', ${input.partitionKey}, true),
                   set_config('chatmesh.writer_epoch', '1', true)
          `);
          await tx
            .insert(users)
            .values([
              {
                id: recipientId,
                name: "Multi Partition Recipient",
                email: `${recipientId}@test.invalid`,
                ageVerifiedAt: new Date(),
              },
              {
                id: senderId,
                name: `Sender ${input.tag}`,
                email: `${senderId}@test.invalid`,
                ageVerifiedAt: new Date(),
              },
            ])
            .onConflictDoNothing();
          await tx.insert(matches).values({ id: matchId, userA, userB });
          await ensureConversation(tx, { matchId, userA, userB });
        }),
      );
      const clientIds: string[] = [];
      for (let i = 1; i <= input.messages; i += 1) {
        const clientId = `obx-${input.tag}-${i}-${suffix}`;
        const result = await mesh.runOnWriter(input.partitionKey, (db) =>
          db.transaction((tx) =>
            appendMessage(tx, {
              matchId,
              senderId,
              clientId,
              body: `${input.tag} message ${i}`,
              kind: "text",
            }),
          ),
        );
        expect(result.status).toBe("created");
        clientIds.push(clientId);
      }
      return { matchId, senderId, clientIds };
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
            name: `obx-node-a-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 100,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `obx:a:${suffix}`,
            config: {},
          },
          {
            kind: "laptop-pg",
            name: `obx-node-b-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 90,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `obx:b:${suffix}`,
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
      const ctx = await getAppMeshContext();
      adapterA = ctx.adapters.get(nodeAId)!;
      adapterB = ctx.adapters.get(nodeBId)!;
      mesh = ctx.mesh;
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

    it("keeps at most one pending hint per recipient per node and recovers every conversation by cursor", async () => {
      const a1Partition = await pickPartition();
      const a2Partition = await pickPartition();
      const b1Partition = await pickPartition();
      const unrelatedPartition = await pickPartition();

      // Node A: two conversations/partitions for the same recipient, plus an
      // unrelated recipient whose hint must not be consumed or lost.
      const a1 = await seedConversation({
        partitionKey: a1Partition,
        nodeId: nodeAId,
        adapter: adapterA,
        tag: "a1",
        messages: 4,
      });
      const a2 = await seedConversation({
        partitionKey: a2Partition,
        nodeId: nodeAId,
        adapter: adapterA,
        tag: "a2",
        messages: 3,
      });
      const unrelatedConv = await seedConversation({
        partitionKey: unrelatedPartition,
        nodeId: nodeAId,
        adapter: adapterA,
        tag: "unrelated",
        recipientId: unrelated,
        messages: 2,
      });
      // Node B: one conversation/partition for the same recipient.
      const b1 = await seedConversation({
        partitionKey: b1Partition,
        nodeId: nodeBId,
        adapter: adapterB,
        tag: "b1",
        messages: 5,
      });

      const rowsA = await adapterA.sql<
        {
          dedupe_key: string;
          coalesced_count: number;
          payload: { sequence?: number; conversationId?: string };
          status: string;
        }[]
      >`
        select dedupe_key, coalesced_count, payload, status
        from outbox_events
        where dedupe_key in (${`user:${recipient}:sync`}, ${`user:${unrelated}:sync`})
        order by dedupe_key
      `;
      const rowsB = await adapterB.sql<
        {
          dedupe_key: string;
          coalesced_count: number;
          payload: { sequence?: number; conversationId?: string };
          status: string;
        }[]
      >`
        select dedupe_key, coalesced_count, payload, status
        from outbox_events
        where dedupe_key = ${`user:${recipient}:sync`}
      `;

      const recipientHintsA = rowsA.filter(
        (row) => row.dedupe_key === `user:${recipient}:sync`,
      );
      const unrelatedHintsA = rowsA.filter(
        (row) => row.dedupe_key === `user:${unrelated}:sync`,
      );
      expect(recipientHintsA).toHaveLength(1);
      expect(recipientHintsA[0]?.status).toBe("pending");
      // 4 + 3 sends across two partitions on node A coalesce into one hint.
      expect(Number(recipientHintsA[0]?.coalesced_count)).toBe(6);
      // Unrelated recipient keeps its own independent pending hint.
      expect(unrelatedHintsA).toHaveLength(1);
      expect(Number(unrelatedHintsA[0]?.coalesced_count)).toBe(1);

      expect(rowsB).toHaveLength(1);
      expect(rowsB[0]?.status).toBe("pending");
      expect(Number(rowsB[0]?.coalesced_count)).toBe(4);

      // Maximum pending hints for one recipient across all nodes: 1 per node
      // (2 total across 2 nodes), never one per conversation or per message.
      const maxPendingHintsPerRecipientPerNode = 1;
      const totalPendingHintsAcrossNodes = recipientHintsA.length + rowsB.length;
      expect(maxPendingHintsPerRecipientPerNode).toBe(1);
      expect(totalPendingHintsAcrossNodes).toBe(2);

      // Every conversation recovers all committed messages by cursor sync even
      // though the notification hints were coalesced to a single row per node.
      for (const [conv, expected, adapter] of [
        [a1, 4, adapterA],
        [a2, 3, adapterA],
        [b1, 5, adapterB],
      ] as const) {
        const page = await syncConversation(
          { matchId: conv.matchId, userId: recipient, after: 0, limit: 100 },
          adapter.db,
        );
        expect(page).not.toBeNull();
        expect(page?.reset).toBe(false);
        const events = page && !page.reset ? page.events : [];
        const created = events.filter((e) => e.type === "message.created");
        expect(created).toHaveLength(expected);
        const recoveredClientIds = created
          .map(
            (e) => (e.payload as { message?: { clientId?: string } }).message?.clientId,
          )
          .filter((id): id is string => typeof id === "string")
          .sort();
        expect(recoveredClientIds).toEqual([...conv.clientIds].sort());
      }
      // Unrelated conversation also still recovers its messages.
      const unrelatedPage = await syncConversation(
        {
          matchId: unrelatedConv.matchId,
          userId: unrelated,
          after: 0,
          limit: 100,
        },
        adapterA.db,
      );
      const unrelatedEvents =
        unrelatedPage && !unrelatedPage.reset ? unrelatedPage.events : [];
      expect(unrelatedEvents.filter((e) => e.type === "message.created")).toHaveLength(2);
    }, 120_000);
  },
);
