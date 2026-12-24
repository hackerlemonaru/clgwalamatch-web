import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { and, eq, inArray } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import {
  accountErasureRequests,
  blocks,
  databasePlacements,
  matches,
  partitionReconciliationJobs,
  partitionTransfers,
  providerNodes,
  realtimeSessions,
  sessions,
  users,
} from "@/lib/db/schema";
import { appendMessage } from "@/lib/chatmesh/core/chat";
import { getChatSync, sendChatMessage } from "@/lib/chatmesh/core/service";
import { isRealtimeSessionValid } from "@/lib/chatmesh/realtime/session";
import { canViewMedia } from "@/lib/media/access";
import {
  DatabaseMesh,
  applyMigrationsToUrl,
  type DatabaseNodeAdapter,
} from "@/lib/chatmesh/dbmesh";
import {
  deleteAccountOnAllMeshNodes,
  enqueueSessionRevocation,
  getAppMeshContext,
  reconcileAccountErasureRequests,
  resetAppMeshForTests,
  runReconciliationJobs,
  syncBlockPair,
  withConversationTransaction,
} from "@/lib/chatmesh/dbmesh/app-router";

const suffix = randomUUID().slice(0, 8);
const DB_A = `cwm_sec_a_${suffix}`;
const DB_B = `cwm_sec_b_${suffix}`;

function replaceDbName(baseUrl: string, name: string): string {
  if (!baseUrl) return "";
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!hasDb)(
  "B86 global security and account erasure (partition unreachable)",
  () => {
    const adminUrl = replaceDbName(TEST_DB, "postgres");
    const aUrl = replaceDbName(TEST_DB, DB_A);
    const bUrl = replaceDbName(TEST_DB, DB_B);
    const createdNodes: string[] = [];
    const createdUsers: string[] = [];
    const createdMatches: string[] = [];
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

    async function loadMeshContext() {
      const ctx = await getAppMeshContext();
      adapterA = ctx.adapters.get(nodeAId)!;
      adapterB = ctx.adapters.get(nodeBId)!;
      mesh = ctx.mesh;
      return ctx;
    }

    async function setNodeBReachable(reachable: boolean) {
      process.env.CHATMESH_DB_NODE_2_URL = reachable
        ? bUrl
        : "postgres://cwm@127.0.0.1:1/cwm_sec_unreachable";
      await resetAppMeshForTests();
      await loadMeshContext();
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
            name: `sec-node-a-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 100,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `sec:a:${suffix}`,
            config: {},
          },
          {
            kind: "laptop-pg",
            name: `sec-node-b-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 90,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `sec:b:${suffix}`,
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
      await loadMeshContext();
    }, 120_000);

    afterAll(async () => {
      await resetAppMeshForTests();
      const control = getDb();
      if (createdMatches.length > 0) {
        await control
          .delete(blocks)
          .where(
            inArray(
              blocks.blocker,
              createdUsers.length > 0 ? createdUsers : ["__none__"],
            ),
          );
        await control.delete(matches).where(inArray(matches.id, createdMatches));
      }
      if (createdUsers.length > 0) {
        await control
          .delete(accountErasureRequests)
          .where(inArray(accountErasureRequests.userId, createdUsers));
        await control
          .delete(partitionReconciliationJobs)
          .where(inArray(partitionReconciliationJobs.userId, createdUsers));
        await control
          .delete(realtimeSessions)
          .where(inArray(realtimeSessions.userId, createdUsers));
        await control.delete(sessions).where(inArray(sessions.userId, createdUsers));
        await control.delete(users).where(inArray(users.id, createdUsers));
      }
      if (createdPartitions.length > 0) {
        await control
          .delete(partitionTransfers)
          .where(inArray(partitionTransfers.partitionKey, createdPartitions));
        await control
          .delete(databasePlacements)
          .where(inArray(databasePlacements.partitionKey, createdPartitions));
      }
      if (createdNodes.length > 0) {
        await control
          .delete(providerNodes)
          .where(inArray(providerNodes.id, createdNodes));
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

    type Pair = {
      userA: string;
      userB: string;
      matchId: string;
      partitionKey: string;
      clientId: string;
    };

    async function setupPair(tag: string, writerNodeId: string): Promise<Pair> {
      const userA = `sec-a-${tag}-${suffix}`;
      const userB = `sec-b-${tag}-${suffix}`;
      const control = getDb();
      await control.insert(users).values([
        {
          id: userA,
          name: `Sec A ${tag}`,
          email: `${userA}@test.invalid`,
          ageVerifiedAt: new Date(),
        },
        {
          id: userB,
          name: `Sec B ${tag}`,
          email: `${userB}@test.invalid`,
          ageVerifiedAt: new Date(),
        },
      ]);
      createdUsers.push(userA, userB);
      let matchId = "";
      let partitionKey = "";
      for (let attempt = 0; attempt < 128; attempt += 1) {
        matchId = randomUUID();
        partitionKey = DatabaseMesh.partitionForConversation(matchId);
        if (!createdPartitions.includes(partitionKey)) break;
      }
      expect(createdPartitions).not.toContain(partitionKey);
      createdPartitions.push(partitionKey);
      await control.insert(matches).values({ id: matchId, userA, userB });
      createdMatches.push(matchId);
      await mesh.ensurePlacement(partitionKey, writerNodeId, 1);
      const clientId = `sec-${tag}-seed-${suffix}`;
      const seeded = await withConversationTransaction(
        matchId,
        (tx) =>
          appendMessage(tx, {
            matchId,
            senderId: userA,
            clientId,
            body: `seed ${tag}`,
            kind: "text",
          }),
        { actorId: userA },
      );
      expect(seeded.status).toBe("created");
      return { userA, userB, matchId, partitionKey, clientId };
    }

    function partitionAdapter(nodeId: string) {
      return nodeId === nodeAId ? adapterA : adapterB;
    }

    async function makeJobsDue(userIds: string[]) {
      const control = getDb();
      await control
        .update(partitionReconciliationJobs)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(
          and(
            inArray(partitionReconciliationJobs.userId, userIds),
            eq(partitionReconciliationJobs.status, "pending"),
          ),
        );
    }

    it("blocks conversation writes/reads from authoritative global block while the partition is unreachable, then reconciles durably", async () => {
      const p = await setupPair("block", nodeBId);
      const writerB = partitionAdapter(nodeBId);
      const before = await writerB.sql<{ count: string }[]>`
      select count(*)::text as count from messages where match_id = ${p.matchId}::uuid
    `;
      const control = getDb();
      // Global control block is authoritative even though the partition copy is
      // stale and the partition database is unreachable.
      await control.insert(blocks).values({ blocker: p.userA, blocked: p.userB });
      await setNodeBReachable(false);
      await syncBlockPair(p.userA, p.userB, true);
      const pendingJobs = await control
        .select()
        .from(partitionReconciliationJobs)
        .where(
          and(
            eq(partitionReconciliationJobs.userId, p.userA),
            eq(partitionReconciliationJobs.kind, "block"),
          ),
        );
      expect(pendingJobs[0]?.status).toBe("pending");

      const sendA = await sendChatMessage(p.userA, {
        matchId: p.matchId,
        clientId: `sec-block-a-${suffix}`,
        body: "blocked send",
      });
      expect(sendA).toMatchObject({ ok: false, code: "SAFETY_BLOCKED" });
      const sendB = await sendChatMessage(p.userB, {
        matchId: p.matchId,
        clientId: `sec-block-b-${suffix}`,
        body: "blocked send reverse",
      });
      expect(sendB).toMatchObject({ ok: false, code: "SAFETY_BLOCKED" });
      const sync = await getChatSync(p.userA, { matchId: p.matchId, after: 0 });
      expect(sync).toMatchObject({ ok: false, code: "SAFETY_BLOCKED" });

      // Partition returns: the durable job propagates blocks into the partition.
      await setNodeBReachable(true);
      const writerB2 = partitionAdapter(nodeBId);
      const staleBlockCount = await writerB2.sql<{ count: string }[]>`
      select count(*)::text as count from blocks
       where blocker = ${p.userA} and blocked = ${p.userB}
    `;
      expect(Number(staleBlockCount[0]!.count)).toBe(0);
      await makeJobsDue([p.userA]);
      const reconciled = await runReconciliationJobs(50);
      expect(reconciled.done).toBeGreaterThanOrEqual(1);
      const blockRow = await writerB2.sql<{ count: string }[]>`
      select count(*)::text as count from blocks
       where blocker = ${p.userA} and blocked = ${p.userB}
    `;
      expect(Number(blockRow[0]!.count)).toBe(1);
      const after = await writerB2.sql<{ count: string }[]>`
      select count(*)::text as count from messages where match_id = ${p.matchId}::uuid
    `;
      expect(Number(after[0]!.count)).toBe(Number(before[0]!.count));
      const jobAfter = await control
        .select()
        .from(partitionReconciliationJobs)
        .where(eq(partitionReconciliationJobs.id, pendingJobs[0]!.id));
      expect(jobAfter[0]?.status).toBe("done");
    }, 60_000);

    it("rejects banned/deleted senders and revoked sessions using global state, and propagates session revocation when a node is unreachable", async () => {
      const p = await setupPair("revoke", nodeAId);
      const control = getDb();
      const sid = `sec-session-${suffix}`;
      await control.insert(sessions).values({
        id: sid,
        token: `sec-token-${suffix}`,
        userId: p.userA,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const writerA = partitionAdapter(nodeAId);
      await writerA.sql`
      insert into sessions (id, token, user_id, expires_at)
      values (${`node-${sid}`}, ${`token-node-${suffix}`}, ${p.userA}, now() + interval '1 hour')
    `;
      await writerA.sql`
      insert into realtime_sessions (user_id, provider_kind, connection_id, state, expires_at, channels)
      values (${p.userA}, 'ably', ${`conn-${suffix}`}, 'active', now() + interval '1 hour', '[]'::jsonb)
    `;
      await control
        .update(users)
        .set({ accountStatus: "banned" })
        .where(eq(users.id, p.userA));

      const valid = await isRealtimeSessionValid(control, {
        userId: p.userA,
        sessionId: sid,
      });
      expect(valid.active).toBe(false);
      expect(valid.reason).toBe("account_banned");

      const send = await sendChatMessage(p.userA, {
        matchId: p.matchId,
        clientId: `sec-banned-${suffix}`,
        body: "banned send",
      });
      expect(send).toMatchObject({ ok: false, code: "AUTH_REVOKED" });
      const sync = await getChatSync(p.userA, { matchId: p.matchId, after: 0 });
      expect(sync).toMatchObject({ ok: false, code: "AUTH_REVOKED" });

      // Partition A still has the provisioned user active and stale session the
      // last time it was written; B is unreachable while revocation runs.
      await setNodeBReachable(false);
      const created = await enqueueSessionRevocation(p.userA);
      expect(created).toBe(2);
      await makeJobsDue([p.userA]);
      const firstRun = await runReconciliationJobs(50);
      expect(firstRun.failed).toBeGreaterThanOrEqual(1);
      const writerA2 = partitionAdapter(nodeAId);
      const activeA = await writerA2.sql<{ count: string }[]>`
      select count(*)::text as count from realtime_sessions
       where user_id = ${p.userA} and state = 'active'
    `;
      expect(Number(activeA[0]!.count)).toBe(0);
      const sessionsA = await writerA2.sql<{ count: string }[]>`
      select count(*)::text as count from sessions where user_id = ${p.userA}
    `;
      expect(Number(sessionsA[0]!.count)).toBe(0);
      const pendingAfterFirst = await control
        .select()
        .from(partitionReconciliationJobs)
        .where(
          and(
            eq(partitionReconciliationJobs.userId, p.userA),
            eq(partitionReconciliationJobs.kind, "session_revocation"),
            eq(partitionReconciliationJobs.status, "pending"),
          ),
        );
      expect(pendingAfterFirst).toHaveLength(1);

      // Node B returns; durable revocation job completes.
      await setNodeBReachable(true);
      await makeJobsDue([p.userA]);
      await runReconciliationJobs(50);
      const remaining = await control
        .select()
        .from(partitionReconciliationJobs)
        .where(
          and(
            eq(partitionReconciliationJobs.userId, p.userA),
            eq(partitionReconciliationJobs.kind, "session_revocation"),
            eq(partitionReconciliationJobs.status, "pending"),
          ),
        );
      expect(remaining).toHaveLength(0);

      // Deleted account is also rejected by the global identity check.
      await control
        .update(users)
        .set({ accountStatus: "active", deletedAt: new Date() })
        .where(eq(users.id, p.userA));
      const deletedSend = await sendChatMessage(p.userA, {
        matchId: p.matchId,
        clientId: `sec-deleted-send-${suffix}`,
        body: "deleted send",
      });
      expect(deletedSend).toMatchObject({ ok: false, code: "AUTH_REVOKED" });
    }, 60_000);

    it("keeps account erasure pending while a partition is unreachable and until partition deletion jobs finish; denies deleted media", async () => {
      const p = await setupPair("erase", nodeBId);
      const control = getDb();
      await control
        .update(users)
        .set({
          deletedAt: new Date(),
          email: `deleted+${p.userA}@clgwalamatch.invalid`,
          name: "Deleted user",
        })
        .where(eq(users.id, p.userA));

      // Deleted user's private media is denied even to an active viewer.
      expect(await canViewMedia(`chat/${p.userA}/photo-${suffix}.jpg`, p.userB)).toBe(
        false,
      );
      const sendDeleted = await sendChatMessage(p.userA, {
        matchId: p.matchId,
        clientId: `sec-erase-send-${suffix}`,
        body: "deleted user send",
      });
      expect(sendDeleted).toMatchObject({ ok: false, code: "AUTH_REVOKED" });

      await setNodeBReachable(false);
      const first = await deleteAccountOnAllMeshNodes(p.userA);
      expect(first.ok).toBe(false);
      expect(first.status).toBe("pending");
      expect(first.pendingJobs).toBeGreaterThan(0);
      const [requestBefore] = await control
        .select()
        .from(accountErasureRequests)
        .where(eq(accountErasureRequests.userId, p.userA));
      expect(requestBefore?.status).not.toBe("complete");

      // The unreachable partition still has stale data (erasure not complete).
      await control
        .update(accountErasureRequests)
        .set({ status: "pending" })
        .where(eq(accountErasureRequests.userId, p.userA));

      await setNodeBReachable(true);
      const writerB = partitionAdapter(nodeBId);
      // Simulate a media object deletion still pending on the returning node:
      // erasure must not be marked complete until that job is done.
      await writerB.sql`
      insert into deletion_jobs (subject_type, subject_id, object_key, reason, status)
      values ('account', ${p.userA}, ${`chat/${p.userA}/photo-${suffix}.jpg`}, 'account erasure', 'pending')
    `;
      await makeJobsDue([p.userA]);
      const reconciled = await runReconciliationJobs(50);
      expect(reconciled.done).toBeGreaterThanOrEqual(1);
      const [requestMediaPending] = await control
        .select()
        .from(accountErasureRequests)
        .where(eq(accountErasureRequests.userId, p.userA));
      expect(requestMediaPending?.status).toBe("pending");

      const matchOnB = await writerB.sql<{ count: string }[]>`
      select count(*)::text as count from matches where id = ${p.matchId}::uuid
    `;
      expect(Number(matchOnB[0]!.count)).toBe(0);
      const userOnB = await writerB.sql<{ deleted_at: Date | null }[]>`
      select deleted_at from users where id = ${p.userA}
    `;
      expect(userOnB[0]?.deleted_at).not.toBeNull();
      expect(await canViewMedia(`chat/${p.userA}/photo-${suffix}.jpg`, p.userB)).toBe(
        false,
      );

      // Finish object deletion job on the node; re-evaluation marks complete.
      await writerB.sql`
      update deletion_jobs set status = 'done', completed_at = now()
       where subject_id = ${p.userA}
    `;
      const evaluated = await reconcileAccountErasureRequests(50);
      expect(evaluated.complete).toBeGreaterThanOrEqual(1);
      const [requestAfter] = await control
        .select()
        .from(accountErasureRequests)
        .where(eq(accountErasureRequests.userId, p.userA));
      expect(requestAfter?.status).toBe("complete");
      expect(requestAfter?.completedAt).not.toBeNull();
    }, 60_000);
  },
);
