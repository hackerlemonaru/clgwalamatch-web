import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
} from "@/lib/chatmesh/dbmesh";
import { withWriterContext } from "@/lib/chatmesh/dbmesh/context";

const suffix = randomUUID().slice(0, 8);
const DB_A = `cwm_chaos_a_${suffix}`;
const DB_B = `cwm_chaos_b_${suffix}`;
const DB_C = `cwm_chaos_c_${suffix}`;

function replaceDbName(baseUrl: string, name: string): string {
  if (!baseUrl) return "";
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Adapter that can simulate a node becoming unreachable (SQL + fence RPCs). */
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

/** Control-plane wrapper that can throw during placement promotion. */
function faultableControl(flags: { failPromotion?: boolean }) {
  const real = getDb();
  return new Proxy(real as object, {
    get(target, prop, receiver) {
      if (prop === "update") {
        return (table: unknown) => {
          const builder = (real as unknown as { update: (t: unknown) => unknown }).update(
            table,
          );
          if (!flags.failPromotion) return builder;
          return new Proxy(builder as object, {
            get(b, p) {
              if (p === "set") {
                return (values: Record<string, unknown>) => {
                  if (
                    flags.failPromotion &&
                    "writerNodeId" in values &&
                    values.migrationState === "steady"
                  ) {
                    flags.failPromotion = false;
                    throw new Error("control_plane_unavailable_during_promotion");
                  }
                  return (b as { set: (v: unknown) => unknown }).set(values);
                };
              }
              const value = Reflect.get(b, p);
              return typeof value === "function" ? value.bind(b) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(real) : value;
    },
  }) as typeof real;
}

describe.skipIf(!hasDb)("DatabaseMesh failover safety under injected failures", () => {
  const adminUrl = replaceDbName(TEST_DB, "postgres");
  const aUrl = replaceDbName(TEST_DB, DB_A);
  const bUrl = replaceDbName(TEST_DB, DB_B);
  const cUrl = replaceDbName(TEST_DB, DB_C);
  const createdNodes: string[] = [];
  const createdPartitions: string[] = [];
  let mesh: DatabaseMesh;
  const controlFlags: { failPromotion?: boolean } = {};
  let meshFaultyControl: DatabaseMesh;
  let adapterA: FaultyAdapter;
  let adapterB: FaultyAdapter;
  let adapterC: FaultyAdapter;
  let nodeAId = "";
  let nodeBId = "";
  let nodeCId = "";

  beforeAll(async () => {
    const admin = postgres(adminUrl, { max: 1 });
    for (const name of [DB_A, DB_B, DB_C]) {
      await admin.unsafe(`drop database if exists "${name}" with (force)`);
      await admin.unsafe(`create database "${name}"`);
    }
    await admin.end();
    await applyMigrationsToUrl(aUrl);
    await applyMigrationsToUrl(bUrl);
    await applyMigrationsToUrl(cUrl);

    const control = getDb();
    const inserted = await control
      .insert(providerNodes)
      .values([
        {
          kind: "laptop-pg",
          name: `chaos-node-a-${suffix}`,
          roles: ["chat-store", "core"],
          priority: 100,
          state: "healthy",
          ownerApproved: true,
          verifiedAt: new Date(),
          quotaScope: `chaos:a:${suffix}`,
          config: {},
        },
        {
          kind: "laptop-pg",
          name: `chaos-node-b-${suffix}`,
          roles: ["chat-store", "core"],
          priority: 90,
          state: "healthy",
          ownerApproved: true,
          verifiedAt: new Date(),
          quotaScope: `chaos:b:${suffix}`,
          config: {},
        },
        {
          kind: "laptop-pg",
          name: `chaos-node-c-${suffix}`,
          roles: ["chat-store", "core"],
          priority: 80,
          state: "healthy",
          ownerApproved: true,
          verifiedAt: new Date(),
          quotaScope: `chaos:c:${suffix}`,
          config: {},
        },
      ])
      .returning();
    nodeAId = inserted[0]!.id;
    nodeBId = inserted[1]!.id;
    nodeCId = inserted[2]!.id;
    createdNodes.push(nodeAId, nodeBId, nodeCId);
    adapterA = new FaultyAdapter({ id: nodeAId, name: "chaos-a", url: aUrl, maxPool: 4 });
    adapterB = new FaultyAdapter({ id: nodeBId, name: "chaos-b", url: bUrl, maxPool: 4 });
    adapterC = new FaultyAdapter({ id: nodeCId, name: "chaos-c", url: cUrl, maxPool: 4 });
    mesh = new DatabaseMesh({
      controlDb: control,
      nodes: [adapterA, adapterB, adapterC],
    });
    meshFaultyControl = new DatabaseMesh({
      controlDb: faultableControl(controlFlags),
      nodes: [adapterA, adapterB, adapterC],
    });
  }, 120_000);

  afterEach(() => {
    adapterA.offline = false;
    adapterB.offline = false;
    adapterC.offline = false;
    controlFlags.failPromotion = false;
  });

  afterAll(async () => {
    await adapterA?.close();
    await adapterB?.close();
    await adapterC?.close();
    const control = getDb();
    if (createdNodes.length > 0) {
      await control.delete(providerNodes).where(inArray(providerNodes.id, createdNodes));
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
    for (const name of [DB_A, DB_B, DB_C]) {
      await admin.unsafe(`drop database if exists "${name}" with (force)`);
    }
    await admin.end();
  }, 60_000);

  async function setup(tag: string, usingMesh = mesh) {
    const u1 = `chaos-u1-${tag}-${suffix}`;
    const u2 = `chaos-u2-${tag}-${suffix}`;
    await adapterA.db.insert(users).values([
      {
        id: u1,
        name: "Chaos One",
        email: `${u1}@test.invalid`,
        ageVerifiedAt: new Date(),
      },
      {
        id: u2,
        name: "Chaos Two",
        email: `${u2}@test.invalid`,
        ageVerifiedAt: new Date(),
      },
    ]);
    let matchId = "";
    let partitionKey = "";
    // Pick a match whose derived shard is not already populated by an earlier
    // test in this shared isolated database (partitions are hashed buckets).
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const [match] = await adapterA.db
        .insert(matches)
        .values({ userA: u1 < u2 ? u1 : u2, userB: u1 < u2 ? u2 : u1 })
        .returning({ id: matches.id });
      matchId = match!.id;
      partitionKey = DatabaseMesh.partitionForConversation(matchId);
      if (!createdPartitions.includes(partitionKey)) break;
      await adapterA.db.delete(matches).where(eq(matches.id, matchId));
    }
    expect(createdPartitions).not.toContain(partitionKey);
    createdPartitions.push(partitionKey);
    await usingMesh.ensurePlacement(partitionKey, nodeAId, 1);
    await adapterA.setFenceEpoch(partitionKey, 1, `chaos:${tag}:init`);
    await adapterA.db.transaction((tx) =>
      ensureConversation(tx, {
        matchId,
        userA: u1 < u2 ? u1 : u2,
        userB: u1 < u2 ? u2 : u1,
      }),
    );
    const acknowledged: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const clientId = `chaos-${tag}-${i}-${suffix}`;
      const result = await usingMesh.runOnWriter(partitionKey, (db) =>
        db.transaction((tx) =>
          appendMessage(tx, {
            matchId,
            senderId: u1,
            clientId,
            body: `baseline ${i}`,
            kind: "text",
          }),
        ),
      );
      expect(result.status).toBe("created");
      acknowledged.push(clientId);
    }
    return { u1, u2, matchId, partitionKey, acknowledged };
  }

  async function countMessages(adapter: DatabaseNodeAdapter, matchId: string) {
    const rows = await adapter.sql<{ count: string }[]>`
        select count(*)::text as count from messages where match_id = ${matchId}
      `;
    return Number(rows[0]!.count);
  }

  it("source unreachable during transfer pauses writes and rollback resumes at a higher epoch", async () => {
    const p = await setup("src-outage");
    await expect(
      mesh.transferOwnership({
        partitionKey: p.partitionKey,
        toNodeId: nodeBId,
        actor: "chaos-operator",
        onAfterFence: async () => {
          adapterA.offline = true;
        },
      }),
    ).rejects.toThrow(/mesh_transfer_failed:sync/);
    const paused = await mesh.getPlacement(p.partitionKey);
    expect(paused?.migrationState).toBe("rollback");
    await expect(
      mesh.runOnWriter(p.partitionKey, (db) =>
        db.transaction((tx) =>
          appendMessage(tx, {
            matchId: p.matchId,
            senderId: p.u1,
            clientId: `chaos-src-outage-pending-${suffix}`,
            body: "must stay pending while fenced",
            kind: "text",
          }),
        ),
      ),
    ).rejects.toThrow(/mesh_writer_paused_fenced/);
    adapterA.offline = false;
    expect(await countMessages(adapterA, p.matchId)).toBe(5);
    const rolledBack = await mesh.rollbackTransfer({
      partitionKey: p.partitionKey,
      actor: "chaos-operator",
    });
    expect(rolledBack.writerNodeId).toBe(nodeAId);
    expect(rolledBack.ownershipEpoch).toBeGreaterThan(2);
    const resumed = await mesh.runOnWriter(p.partitionKey, (db) =>
      db.transaction((tx) =>
        appendMessage(tx, {
          matchId: p.matchId,
          senderId: p.u1,
          clientId: `chaos-src-outage-pending-${suffix}`,
          body: "must stay pending while fenced",
          kind: "text",
        }),
      ),
    );
    expect(resumed.status).toBe("created");
    expect(await countMessages(adapterA, p.matchId)).toBe(6);
  }, 60_000);

  it("target crash before promotion leaves writes paused and rollback works with target offline", async () => {
    const p = await setup("target-crash");
    await expect(
      mesh.transferOwnership({
        partitionKey: p.partitionKey,
        toNodeId: nodeBId,
        actor: "chaos-operator",
        onBeforePromote: () => {
          adapterB.offline = true;
        },
      }),
    ).rejects.toThrow(/mesh_transfer_failed:promote_target/);
    const paused = await mesh.getPlacement(p.partitionKey);
    expect(paused?.migrationState).toBe("rollback");
    expect(paused?.writerNodeId).toBe(nodeAId);
    expect(await adapterA.readFenceEpoch(p.partitionKey)).toBe(3);
    await expect(
      mesh.runOnWriter(p.partitionKey, (db) =>
        db.transaction((tx) =>
          appendMessage(tx, {
            matchId: p.matchId,
            senderId: p.u1,
            clientId: `chaos-target-crash-pending-${suffix}`,
            body: "paused target crash",
            kind: "text",
          }),
        ),
      ),
    ).rejects.toThrow(/mesh_writer_paused_fenced/);

    const rolledBack = await mesh.rollbackTransfer({
      partitionKey: p.partitionKey,
      actor: "chaos-operator",
    });
    adapterB.offline = false;
    // Promotion never completed: target authoritative tables stay untouched
    // (staged copy only, no partial import), so B owns zero authoritative messages.
    expect(await countMessages(adapterB, p.matchId)).toBe(0);
    expect(rolledBack.writerNodeId).toBe(nodeAId);
    expect(rolledBack.ownershipEpoch).toBeGreaterThanOrEqual(4);
    expect(rolledBack.migrationState).toBe("steady");
    const resumed = await mesh.runOnWriter(p.partitionKey, (db) =>
      db.transaction((tx) =>
        appendMessage(tx, {
          matchId: p.matchId,
          senderId: p.u1,
          clientId: `chaos-target-crash-pending-${suffix}`,
          body: "paused target crash",
          kind: "text",
        }),
      ),
    );
    expect(resumed.status).toBe("created");
    expect(await countMessages(adapterA, p.matchId)).toBe(6);
    // Target was never promoted: a direct epoch 2 writer cannot create data
    // there (fence epoch mismatch or no authoritative conversation rows).
    let directTargetBlocked = false;
    try {
      const direct = await withWriterContext(
        { partitionKey: p.partitionKey, epoch: 2 },
        () =>
          adapterB.db.transaction((tx) =>
            appendMessage(tx, {
              matchId: p.matchId,
              senderId: p.u1,
              clientId: `chaos-target-crash-b-${suffix}`,
              body: "conflict on never-promoted target",
              kind: "text",
            }),
          ),
      );
      directTargetBlocked = direct.status === "not_found";
    } catch (error) {
      directTargetBlocked = /epoch/.test(String(error));
    }
    expect(directTargetBlocked).toBe(true);
    expect(await countMessages(adapterB, p.matchId)).toBe(0);
  }, 60_000);

  it("control plane unavailable during promotion fails closed and rollback fences both nodes", async () => {
    const p = await setup("control-outage", meshFaultyControl);
    controlFlags.failPromotion = true;
    await expect(
      meshFaultyControl.transferOwnership({
        partitionKey: p.partitionKey,
        toNodeId: nodeBId,
        actor: "chaos-operator",
      }),
    ).rejects.toThrow(/mesh_transfer_failed:promote_placement/);
    const paused = await meshFaultyControl.getPlacement(p.partitionKey);
    expect(paused?.migrationState).toBe("rollback");
    expect(paused?.writerNodeId).toBe(nodeAId);
    expect(await adapterA.readFenceEpoch(p.partitionKey)).toBe(3);
    expect(await adapterB.readFenceEpoch(p.partitionKey)).toBe(2);
    await expect(
      meshFaultyControl.runOnWriter(p.partitionKey, (db) =>
        db.transaction((tx) =>
          appendMessage(tx, {
            matchId: p.matchId,
            senderId: p.u1,
            clientId: `chaos-control-outage-pending-${suffix}`,
            body: "paused control promotion",
            kind: "text",
          }),
        ),
      ),
    ).rejects.toThrow(/mesh_writer_paused_fenced/);
    // Target fence was promoted but no placement points at it: a direct
    // epoch-2 write on B must also fail (B is at 2 but app authority is
    // paused); after rollback A is at 4 and B still rejects epoch 4.
    const rolledBack = await meshFaultyControl.rollbackTransfer({
      partitionKey: p.partitionKey,
      actor: "chaos-operator",
    });
    expect(rolledBack.writerNodeId).toBe(nodeAId);
    expect(rolledBack.ownershipEpoch).toBe(4);
    await expect(
      withWriterContext({ partitionKey: p.partitionKey, epoch: 4 }, () =>
        adapterA.db.transaction((tx) =>
          appendMessage(tx, {
            matchId: p.matchId,
            senderId: p.u1,
            clientId: `chaos-control-outage-after-${suffix}`,
            body: "resumed after control rollback",
            kind: "text",
          }),
        ),
      ),
    ).resolves.toMatchObject({ status: "created" });
    await expect(
      withWriterContext({ partitionKey: p.partitionKey, epoch: 4 }, () =>
        adapterB.db.transaction((tx) =>
          appendMessage(tx, {
            matchId: p.matchId,
            senderId: p.u1,
            clientId: `chaos-control-outage-b-${suffix}`,
            body: "conflict on B after rollback",
            kind: "text",
          }),
        ),
      ),
    ).rejects.toThrow(/epoch/);
    expect(await countMessages(adapterA, p.matchId)).toBe(6);
    expect(await countMessages(adapterB, p.matchId)).toBe(5);
  }, 60_000);

  it("two controllers attempting different ownership transfers cannot both win", async () => {
    const p = await setup("two-controllers");
    const holder = { release: null as null | (() => void) };
    const barrier = new Promise<void>((resolve) => {
      holder.release = resolve;
    });
    const attempt = (toNodeId: string, actor: string) =>
      mesh.transferOwnership({
        partitionKey: p.partitionKey,
        toNodeId,
        actor,
        onAfterFence: async () => {
          await Promise.race([
            barrier,
            new Promise((resolve) => setTimeout(resolve, 500)),
          ]);
        },
      });
    const results = await Promise.allSettled([
      attempt(nodeBId, "controller-1"),
      attempt(nodeCId, "controller-2"),
    ]);
    holder.release?.();
    await new Promise((resolve) => setTimeout(resolve, 700));
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(
      /already_in_progress|claim_placement/,
    );
    const placement = await mesh.getPlacement(p.partitionKey);
    expect(placement?.migrationState).toBe("steady");
    expect(placement?.ownershipEpoch).toBe(2);
    expect([nodeBId, nodeCId]).toContain(placement?.writerNodeId);
    const transfers = await mesh.recentTransfers(p.partitionKey);
    expect(transfers.filter((row) => row.state === "completed")).toHaveLength(1);
    const winnerAdapter = placement?.writerNodeId === nodeBId ? adapterB : adapterC;
    const loserAdapter = placement?.writerNodeId === nodeBId ? adapterC : adapterB;
    const winnerRows = await countMessages(winnerAdapter, p.matchId);
    expect(winnerRows).toBe(5);
    expect(await countMessages(loserAdapter, p.matchId)).toBe(0);
    const next = await mesh.runOnWriter(p.partitionKey, (db) =>
      db.transaction((tx) =>
        appendMessage(tx, {
          matchId: p.matchId,
          senderId: p.u1,
          clientId: `chaos-two-controllers-${suffix}`,
          body: "single authoritative writer",
          kind: "text",
        }),
      ),
    );
    expect(next.status).toBe("created");
    expect(await countMessages(winnerAdapter, p.matchId)).toBe(6);
  }, 60_000);

  it("network partition: old writer cannot write, and retry after commit-before-ack is idempotent", async () => {
    const p = await setup("partition-ack");
    const transfer = await mesh.transferOwnership({
      partitionKey: p.partitionKey,
      toNodeId: nodeBId,
      actor: "chaos-operator",
    });
    expect(transfer.toEpoch).toBe(2);
    // Old database remains reachable but rejects old epoch 1 and new epoch 2.
    for (const epoch of [1, 2]) {
      await expect(
        withWriterContext({ partitionKey: p.partitionKey, epoch }, () =>
          adapterA.db.transaction((tx) =>
            appendMessage(tx, {
              matchId: p.matchId,
              senderId: p.u1,
              clientId: `chaos-partition-old-${epoch}-${suffix}`,
              body: "split brain write",
              kind: "text",
            }),
          ),
        ),
      ).rejects.toThrow(/epoch/);
    }
    // App crashes after commit but before acknowledgement: the write is on
    // B, and the client retries the same clientId. It must return the exact
    // same message ID/sequence without creating a duplicate.
    const clientId = `chaos-unacked-${suffix}`;
    const committed = await mesh.runOnWriter(p.partitionKey, (db) =>
      db.transaction((tx) =>
        appendMessage(tx, {
          matchId: p.matchId,
          senderId: p.u1,
          clientId,
          body: "committed but unacknowledged",
          kind: "text",
        }),
      ),
    );
    expect(committed.status).toBe("created");
    const retried = await mesh.runOnWriter(p.partitionKey, (db) =>
      db.transaction((tx) =>
        appendMessage(tx, {
          matchId: p.matchId,
          senderId: p.u1,
          clientId,
          body: "committed but unacknowledged",
          kind: "text",
        }),
      ),
    );
    expect(retried.status).toBe("duplicate");
    if (committed.status === "created" && retried.status === "duplicate") {
      expect(retried.message.id).toBe(committed.message.id);
      expect(retried.message.sequence).toBe(committed.message.sequence);
      expect(committed.message.sequence).toBe(6);
    }
    const bRows = await adapterB.sql<{ seq: string; client_id: string }[]>`
        select sequence::text as seq, client_id from messages
        where match_id = ${p.matchId} order by messages.sequence
      `;
    expect(bRows).toHaveLength(6);
    expect(new Set(bRows.map((row) => row.client_id)).size).toBe(6);
    expect(bRows.map((row) => Number(row.seq))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await countMessages(adapterA, p.matchId)).toBe(5);
    // Recovery back to A transfers the committed row too.
    const recovered = await mesh.transferOwnership({
      partitionKey: p.partitionKey,
      toNodeId: nodeAId,
      actor: "chaos-operator",
    });
    expect(recovered.toEpoch).toBe(4);
    expect(await countMessages(adapterA, p.matchId)).toBe(6);
    expect(await countMessages(adapterB, p.matchId)).toBe(6);
    const placement = await mesh.getPlacement(p.partitionKey);
    expect(placement?.writerNodeId).toBe(nodeAId);
    expect(placement?.ownershipEpoch).toBe(4);
    // Cleanup path check: deletion revocation is tested in mesh.test.ts.
    await getDb()
      .update(databasePlacements)
      .set({ notes: "chaos tests complete" })
      .where(eq(databasePlacements.partitionKey, p.partitionKey));
  }, 60_000);
});
