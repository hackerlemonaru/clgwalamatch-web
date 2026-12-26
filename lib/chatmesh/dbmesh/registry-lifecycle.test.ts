import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { eq, inArray, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { applyMigrationsToUrl } from "@/lib/chatmesh/dbmesh";
import {
  getAppMeshContext,
  refreshAppMeshContext,
  resetAppMeshForTests,
  type AppMeshContext,
} from "@/lib/chatmesh/dbmesh/app-router";
import {
  resetMeshRuntimeMetrics,
  snapshotMeshRuntimeMetrics,
} from "@/lib/chatmesh/dbmesh/instrumentation";
import type { DatabaseNodeAdapter } from "@/lib/chatmesh/dbmesh/adapters";

const suffix = randomUUID().slice(0, 8);
const DB_A = `cwm_life_a_${suffix}`;
const DB_B = `cwm_life_b_${suffix}`;
const DB_C = `cwm_life_c_${suffix}`;

function replaceDbName(baseUrl: string, name: string): string {
  if (!baseUrl) return "";
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!hasDb)("DatabaseMesh registry lifecycle (B107-B110)", () => {
  const adminUrl = replaceDbName(TEST_DB, "postgres");
  const aUrl = replaceDbName(TEST_DB, DB_A);
  const bUrl = replaceDbName(TEST_DB, DB_B);
  const cUrl = replaceDbName(TEST_DB, DB_C);
  const createdNodes: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CHATMESH_APP_MESH",
    "CHATMESH_DB_NODE_1_ID",
    "CHATMESH_DB_NODE_1_URL",
    "CHATMESH_DB_NODE_2_ID",
    "CHATMESH_DB_NODE_2_URL",
    "CHATMESH_DB_NODES",
    "CHATMESH_DB_POOL_URLS",
    "CHATMESH_APP_INITIAL_NODE",
    "CHATMESH_REG_NODE_B_URL",
  ];
  let nodeA = "";
  let nodeB = "";
  let nodeR = "";
  let nodeC = "";

  async function bumpNode(id: string, patch: Record<string, unknown>): Promise<void> {
    await getDb()
      .update(providerNodes)
      .set({ ...patch, version: sql`${providerNodes.version} + 1` })
      .where(eq(providerNodes.id, id));
  }

  beforeAll(async () => {
    for (const key of envKeys) savedEnv[key] = process.env[key];
    process.env.CHATMESH_APP_MESH = "1";
    process.env.CHATMESH_REG_NODE_B_URL = bUrl;
    delete process.env.CHATMESH_DB_NODE_2_ID;
    delete process.env.CHATMESH_DB_NODE_2_URL;
    delete process.env.CHATMESH_DB_NODES;
    delete process.env.CHATMESH_DB_POOL_URLS;
    delete process.env.CHATMESH_APP_INITIAL_NODE;

    const admin = postgres(adminUrl, { max: 1 });
    for (const db of [DB_A, DB_B, DB_C]) {
      await admin.unsafe(`drop database if exists "${db}" with (force)`);
      await admin.unsafe(`create database "${db}"`);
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
          name: `life-node-a-${suffix}`,
          roles: ["chat-store", "core"],
          priority: 100,
          state: "healthy",
          ownerApproved: true,
          verifiedAt: new Date(),
          quotaScope: `life:a:${suffix}`,
          config: {
            databaseUrlEnv: "CHATMESH_DB_NODE_1_URL",
            weight: 3,
            maxPool: 2,
            capabilities: ["chat-store"],
            permissions: ["chat-write"],
          },
        },
        {
          kind: "laptop-pg",
          name: `life-node-b-${suffix}`,
          roles: ["chat-store", "core"],
          priority: 90,
          state: "healthy",
          ownerApproved: true,
          verifiedAt: new Date(),
          quotaScope: `life:b:${suffix}`,
          config: {
            databaseUrlEnv: "CHATMESH_REG_NODE_B_URL",
            weight: 1,
            maxPool: 2,
            capabilities: ["chat-store"],
            permissions: ["chat-write"],
          },
        },
        {
          kind: "ably",
          name: `life-node-r-${suffix}`,
          roles: ["realtime"],
          priority: 80,
          state: "healthy",
          ownerApproved: true,
          verifiedAt: new Date(),
          quotaScope: `life:r:${suffix}`,
          config: {},
        },
        {
          kind: "compute",
          name: `life-node-c-${suffix}`,
          roles: ["compute"],
          priority: 70,
          state: "healthy",
          ownerApproved: true,
          verifiedAt: new Date(),
          quotaScope: `life:c:${suffix}`,
          config: {},
        },
      ])
      .returning({ id: providerNodes.id, name: providerNodes.name });
    nodeA = inserted[0]!.id;
    nodeB = inserted[1]!.id;
    nodeR = inserted[2]!.id;
    nodeC = inserted[3]!.id;
    createdNodes.push(nodeA, nodeB, nodeR, nodeC);
    process.env.CHATMESH_DB_NODE_1_ID = nodeA;
    process.env.CHATMESH_DB_NODE_1_URL = aUrl;
    resetMeshRuntimeMetrics();
    await resetAppMeshForTests();
  }, 120_000);

  afterAll(async () => {
    await resetAppMeshForTests();
    const control = getDb();
    if (createdNodes.length > 0) {
      await control.delete(providerNodes).where(inArray(providerNodes.id, createdNodes));
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const admin = postgres(adminUrl, { max: 1 });
    for (const db of [DB_A, DB_B, DB_C]) {
      await admin.unsafe(`drop database if exists "${db}" with (force)`);
    }
    await admin.end();
  }, 60_000);

  function adapterOf(ctx: AppMeshContext, id: string): DatabaseNodeAdapter {
    const adapter = ctx.adapters.get(id);
    if (!adapter) throw new Error(`missing adapter ${id}`);
    return adapter;
  }

  it("reuses adapters on unchanged, realtime-only and compute-only registry updates", async () => {
    const initial = await getAppMeshContext();
    expect(initial.adapters.has(nodeA)).toBe(true);
    expect(initial.adapters.has(nodeB)).toBe(true);
    expect(initial.adapters.has(nodeR)).toBe(false);
    expect(initial.adapters.has(nodeC)).toBe(false);
    expect(adapterOf(initial, nodeA).maxPool).toBe(2);
    expect(adapterOf(initial, nodeB).maxPool).toBe(2);
    const adapterA = adapterOf(initial, nodeA);
    const adapterB = adapterOf(initial, nodeB);
    const version = initial.registryVersion;

    const unchanged = await refreshAppMeshContext(true);
    expect(unchanged.registryVersion).toBe(version);
    expect(unchanged.contextKey).toBe(initial.contextKey);
    expect(adapterOf(unchanged, nodeA)).toBe(adapterA);
    expect(adapterOf(unchanged, nodeB)).toBe(adapterB);

    // Realtime-only and compute-only rows must not invalidate mesh context.
    await bumpNode(nodeR, { state: "warning" });
    await bumpNode(nodeC, { state: "warning" });
    await getDb()
      .insert(providerNodes)
      .values([
        {
          kind: "ably",
          name: `life-rt-extra-${suffix}`,
          roles: ["realtime"],
          priority: 10,
          state: "healthy",
          ownerApproved: true,
          verifiedAt: new Date(),
          quotaScope: `life:rt:${suffix}`,
          config: {},
        },
        {
          kind: "compute",
          name: `life-cm-extra-${suffix}`,
          roles: ["compute"],
          priority: 10,
          state: "healthy",
          ownerApproved: true,
          verifiedAt: new Date(),
          quotaScope: `life:cm:${suffix}`,
          config: {},
        },
      ])
      .returning({ id: providerNodes.id })
      .then((rows) => createdNodes.push(...rows.map((row) => row.id)));
    const afterNonMesh = await refreshAppMeshContext(true);
    expect(afterNonMesh.registryVersion).toBe(version);
    expect(adapterOf(afterNonMesh, nodeA)).toBe(adapterA);
    expect(adapterOf(afterNonMesh, nodeB)).toBe(adapterB);
    expect(afterNonMesh.adapters.size).toBe(2);
  });

  it("coalesces simultaneous refresh calls into one registry load", async () => {
    const before = snapshotMeshRuntimeMetrics().registryRefreshes;
    const [first, second, third] = await Promise.all([
      refreshAppMeshContext(true),
      refreshAppMeshContext(true),
      refreshAppMeshContext(true),
    ]);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(snapshotMeshRuntimeMetrics().registryRefreshes - before).toBe(1);
  });

  it("removes a retired empty node, retires its adapter and keeps the surviving adapter", async () => {
    const ctx = await getAppMeshContext();
    const oldB = adapterOf(ctx, nodeB);
    const keptA = adapterOf(ctx, nodeA);
    await bumpNode(nodeB, { state: "retired" });
    const next = await refreshAppMeshContext(true);
    expect(next.adapters.has(nodeB)).toBe(false);
    expect(adapterOf(next, nodeA)).toBe(keptA);
    expect(oldB.retired).toBe(true);
    await oldB.retirement;
    expect(oldB.closedAt).not.toBeNull();
    expect(oldB.drainTimedOut).toBe(false);
  });

  it("replaces an adapter on credential/URL change and retires the old pool", async () => {
    await bumpNode(nodeB, { state: "healthy" });
    const before = await refreshAppMeshContext(true);
    const keptA = adapterOf(before, nodeA);
    const previousB = adapterOf(before, nodeB);
    expect(previousB.url).toBe(bUrl);

    process.env.CHATMESH_REG_NODE_B_URL = cUrl;
    const after = await getAppMeshContext();
    const nextB = adapterOf(after, nodeB);
    expect(nextB).not.toBe(previousB);
    expect(nextB.url).toBe(cUrl);
    expect(adapterOf(after, nodeA)).toBe(keptA);
    expect(previousB.retired).toBe(true);
    await previousB.retirement;
    expect(previousB.closedAt).not.toBeNull();

    // Restore the original credential for later tests.
    process.env.CHATMESH_REG_NODE_B_URL = bUrl;
    const restored = await getAppMeshContext();
    expect(adapterOf(restored, nodeB).url).toBe(bUrl);
    expect(nextB.retired).toBe(true);
    await nextB.retirement;
  });

  it("rebuilds only the node whose pool limit changed", async () => {
    const before = await getAppMeshContext();
    const keptA = adapterOf(before, nodeA);
    const oldB = adapterOf(before, nodeB);
    expect(oldB.maxPool).toBe(2);
    await bumpNode(nodeB, {
      config: {
        databaseUrlEnv: "CHATMESH_REG_NODE_B_URL",
        weight: 1,
        maxPool: 3,
        capabilities: ["chat-store"],
        permissions: ["chat-write"],
      },
    });
    const after = await refreshAppMeshContext(true);
    const newB = adapterOf(after, nodeB);
    expect(newB).not.toBe(oldB);
    expect(newB.maxPool).toBe(3);
    expect(adapterOf(after, nodeA)).toBe(keptA);
    expect(oldB.retired).toBe(true);
    await oldB.retirement;
  });

  it("keeps a replaced pool open until an in-flight transaction finishes", async () => {
    const before = await getAppMeshContext();
    const oldB = adapterOf(before, nodeB);
    const hold: { releaseSleep?: () => void; allowFinish?: () => void } = {};
    const sleepStarted = new Promise<void>((resolve) => {
      hold.releaseSleep = resolve;
    });
    const finishGate = new Promise<void>((resolve) => {
      hold.allowFinish = resolve;
    });
    const tx = oldB.db.transaction(async (txClient) => {
      hold.releaseSleep?.();
      await txClient.execute(sql`select 1`);
      await finishGate;
      const rows = await txClient.execute(sql`select 42 as answer`);
      return rows;
    });
    await sleepStarted;
    await bumpNode(nodeB, { state: "retired" });
    const next = await refreshAppMeshContext(true);
    expect(next.adapters.has(nodeB)).toBe(false);
    expect(oldB.retired).toBe(true);
    expect(oldB.getStats().activeTransactions).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(oldB.closedAt).toBeNull();
    hold.allowFinish?.();
    const result = await tx;
    expect(result).toBeTruthy();
    await oldB.retirement;
    expect(oldB.closedAt).not.toBeNull();
    expect(oldB.drainTimedOut).toBe(false);
    expect(oldB.getStats().maxActiveTransactions).toBeGreaterThanOrEqual(1);
  });

  it("keeps the live context on failed refresh and recovers on the next call", async () => {
    await bumpNode(nodeB, { state: "healthy" });
    const live = await refreshAppMeshContext(true);
    const keptA = adapterOf(live, nodeA);
    const keptB = adapterOf(live, nodeB);
    const failuresBefore = snapshotMeshRuntimeMetrics().registryRefreshFailures;
    process.env.CHATMESH_DB_POOL_URLS = JSON.stringify({
      [nodeB]: "postgresql://u:p@other-host.example/other_db",
    });
    await expect(getAppMeshContext()).rejects.toThrow(/pooled_url_target_mismatch/);
    expect(snapshotMeshRuntimeMetrics().registryRefreshFailures).toBe(failuresBefore + 1);
    // The failed load must leave the previous context usable.
    await expect(
      Promise.all([refreshAppMeshContext(true), refreshAppMeshContext(true)]),
    ).rejects.toThrow(/pooled_url_target_mismatch/);
    delete process.env.CHATMESH_DB_POOL_URLS;
    const recovered = await refreshAppMeshContext(true);
    expect(adapterOf(recovered, nodeA)).toBe(keptA);
    expect(adapterOf(recovered, nodeB)).toBe(keptB);
    expect(keptA.retired).toBe(false);
    expect(keptB.retired).toBe(false);
  });
});
