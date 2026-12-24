import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { eq, inArray } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import { databasePlacements, providerNodes } from "@/lib/db/schema";
import { applyMigrationsToUrl } from "@/lib/chatmesh/dbmesh";
import {
  explicitInitialNode,
  getAppMeshContext,
  refreshAppMeshContext,
  resetAppMeshForTests,
  weightedNodeForPartition,
} from "@/lib/chatmesh/dbmesh/app-router";

const suffix = randomUUID().slice(0, 8);
const DB_A = `cwm_reg_a_${suffix}`;
const DB_B = `cwm_reg_b_${suffix}`;
const DB_C = `cwm_reg_c_${suffix}`;

function replaceDbName(baseUrl: string, name: string): string {
  if (!baseUrl) return "";
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!hasDb)(
  "P1 registry-driven node management and deterministic placement",
  () => {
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
      "CHATMESH_APP_INITIAL_NODE",
      "CHATMESH_REG_NODE_B_URL",
      "CHATMESH_REG_NODE_C_URL",
      "CHATMESH_REG_NODE_D_URL",
      "CHATMESH_REG_NODE_E_URL",
      "CHATMESH_REG_NODE_F_URL",
    ];
    let nodeA = "";
    let nodeB = "";
    let nodeC = "";
    let nodeD = "";
    let nodeE = "";
    let nodeF = "";

    beforeAll(async () => {
      for (const key of envKeys) savedEnv[key] = process.env[key];
      process.env.CHATMESH_APP_MESH = "1";
      process.env.CHATMESH_DB_NODE_1_URL = aUrl;
      process.env.CHATMESH_DB_NODE_1_ID = randomUUID();
      process.env.CHATMESH_REG_NODE_B_URL = bUrl;
      process.env.CHATMESH_REG_NODE_C_URL = cUrl;
      process.env.CHATMESH_REG_NODE_D_URL = cUrl;
      process.env.CHATMESH_REG_NODE_E_URL = cUrl;
      process.env.CHATMESH_REG_NODE_F_URL = cUrl;
      delete process.env.CHATMESH_DB_NODE_2_URL;
      delete process.env.CHATMESH_DB_NODE_2_ID;
      delete process.env.CHATMESH_DB_NODES;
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
            name: `reg-node-a-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 100,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `reg:a:${suffix}`,
            config: {
              weight: 3,
              capabilities: ["chat-store"],
              permissions: ["chat-write"],
            },
          },
          {
            kind: "laptop-pg",
            name: `reg-node-b-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 90,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `reg:b:${suffix}`,
            config: {
              databaseUrlEnv: "CHATMESH_REG_NODE_B_URL",
              weight: 1,
              capabilities: ["chat-store"],
              permissions: ["chat-write"],
            },
          },
          {
            kind: "laptop-pg",
            name: `reg-node-c-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 80,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `reg:c:${suffix}`,
            config: {
              databaseUrlEnv: "CHATMESH_REG_NODE_C_URL",
              weight: 1,
              capabilities: ["chat-store"],
              permissions: ["chat-write"],
            },
          },
          {
            kind: "laptop-pg",
            name: `reg-node-d-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 70,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `reg:d:${suffix}`,
            config: { weight: 1 },
          },
          {
            kind: "laptop-pg",
            name: `reg-node-e-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 60,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `reg:e:${suffix}`,
            config: {
              databaseUrlEnv: "CHATMESH_REG_NODE_E_URL",
              weight: 100,
              quotaExhausted: true,
              capabilities: ["chat-store"],
              permissions: ["chat-write"],
            },
          },
          {
            kind: "laptop-pg",
            name: `reg-node-f-${suffix}`,
            roles: ["chat-store", "core"],
            priority: 50,
            state: "healthy",
            ownerApproved: true,
            verifiedAt: new Date(),
            quotaScope: `reg:f:${suffix}`,
            config: {
              databaseUrlEnv: "CHATMESH_REG_NODE_F_URL",
              weight: 50,
              capabilities: ["realtime"],
              permissions: ["chat-write"],
            },
          },
        ])
        .returning({ id: providerNodes.id, name: providerNodes.name });
      nodeA = inserted[0]!.id;
      nodeB = inserted[1]!.id;
      nodeC = inserted[2]!.id;
      nodeD = inserted[3]!.id;
      nodeE = inserted[4]!.id;
      // Explicit env definition selects a specific registry row by ID; its
      // secret reference is verified from the registry config.
      await control
        .update(providerNodes)
        .set({ config: { databaseUrlEnv: "CHATMESH_DB_NODE_1_URL", weight: 3 } })
        .where(eq(providerNodes.id, nodeA));
      nodeF = inserted[5]!.id;
      process.env.CHATMESH_DB_NODE_1_ID = nodeA;
      createdNodes.push(nodeA, nodeB, nodeC, nodeD, nodeE, nodeF);
      await resetAppMeshForTests();
    });

    afterAll(async () => {
      await resetAppMeshForTests();
      const control = getDb();
      if (createdNodes.length > 0) {
        await control
          .delete(databasePlacements)
          .where(inArray(databasePlacements.writerNodeId, createdNodes));
        await control
          .delete(providerNodes)
          .where(inArray(providerNodes.id, createdNodes));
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
    });

    it("discovers only eligible contributed nodes; rejects missing capability, permission and exhausted quota; weighted placement is deterministic and stable", async () => {
      const ctx = await getAppMeshContext();
      const ids = new Set(ctx.nodes.map((node) => node.id));
      expect(ids.has(nodeA)).toBe(true);
      expect(ids.has(nodeB)).toBe(true);
      expect(ids.has(nodeC)).toBe(true);
      // D has no verified secret/env URL reference yet and is not discovered.
      expect(ids.has(nodeD)).toBe(false);
      // E (quota exhausted) and F (missing chat-store capability) are skipped too.
      expect(ids.has(nodeE)).toBe(false);
      expect(ids.has(nodeF)).toBe(false);
      expect(ctx.adapters.get(nodeB)?.url).toBe(bUrl);

      const chosen = new Set<string>();
      for (let i = 0; i < 400; i += 1) {
        chosen.add(explicitInitialNode(ctx, `partition-${i}`));
      }
      // Only A (weight 3), B (weight 1) and C (weight 1) are eligible.
      expect(chosen.has(nodeA)).toBe(true);
      expect(chosen.has(nodeB)).toBe(true);
      expect(chosen.has(nodeC)).toBe(true);
      expect(chosen.has(nodeD)).toBe(false);
      expect(chosen.has(nodeE)).toBe(false);
      expect(chosen.has(nodeF)).toBe(false);

      // Weighted rendezvous distribution follows weights, not remaining quota,
      // and is repeatable for the same partition.
      let aCount = 0;
      let bCount = 0;
      for (let i = 0; i < 1000; i += 1) {
        const pick = weightedNodeForPartition(
          [
            { id: "node-a", weight: 3 },
            { id: "node-b", weight: 1 },
          ],
          `weighted-${i}`,
        );
        if (pick === "node-a") aCount += 1;
        else if (pick === "node-b") bCount += 1;
      }
      expect(aCount / bCount).toBeGreaterThan(2.2);
      expect(aCount / bCount).toBeLessThan(4.2);
      for (let i = 0; i < 20; i += 1) {
        expect(
          weightedNodeForPartition(
            [
              { id: "node-a", weight: 3 },
              { id: "node-b", weight: 1 },
            ],
            `weighted-${i}`,
          ),
        ).toBe(
          weightedNodeForPartition(
            [
              { id: "node-a", weight: 3 },
              { id: "node-b", weight: 1 },
            ],
            `weighted-${i}`,
          ),
        );
      }
    });

    it("keeps existing ownership stable while draining/retired, removes empty retired pools, picks up runtime replacements and versions config", async () => {
      const control = getDb();
      const initial = await getAppMeshContext();
      const existingPartition = `reg-owned-${suffix}`;
      await initial.mesh.ensurePlacement(existingPartition, nodeC, 1);
      const beforeVersion = initial.registryVersion;

      // Node C becomes draining and its config version bumps.
      await control
        .update(providerNodes)
        .set({ state: "draining", version: 2 })
        .where(eq(providerNodes.id, nodeC));
      const drained = await refreshAppMeshContext(true);
      expect(drained.registryVersion).not.toBe(beforeVersion);
      expect(drained.adapters.has(nodeC)).toBe(true);
      expect((await drained.mesh.getPlacement(existingPartition))?.writerNodeId).toBe(
        nodeC,
      );
      for (let i = 0; i < 100; i += 1) {
        expect(explicitInitialNode(drained, `after-drain-${i}`)).not.toBe(nodeC);
      }

      // Retired node still owning a partition remains connected (ownership stays
      // stable until an explicit validated migration).
      await control
        .update(providerNodes)
        .set({ state: "retired", version: 3 })
        .where(eq(providerNodes.id, nodeC));
      const retiredWithOwnership = await refreshAppMeshContext(true);
      expect(retiredWithOwnership.adapters.has(nodeC)).toBe(true);
      expect(
        (await retiredWithOwnership.mesh.getPlacement(existingPartition))?.writerNodeId,
      ).toBe(nodeC);
      expect(explicitInitialNode(retiredWithOwnership, "after-retire-owned")).not.toBe(
        nodeC,
      );

      // Retired node with no placements has its pool removed on refresh.
      await control
        .update(providerNodes)
        .set({ state: "retired", version: 2 })
        .where(eq(providerNodes.id, nodeB));
      const retiredEmpty = await refreshAppMeshContext(true);
      expect(retiredEmpty.adapters.has(nodeB)).toBe(false);
      expect(retiredEmpty.nodes.some((node) => node.id === nodeB)).toBe(false);

      // Runtime replacement: a newly verified contributed node with valid env
      // reference and capability/permission config becomes eligible without restart.
      await control
        .update(providerNodes)
        .set({
          config: {
            databaseUrlEnv: "CHATMESH_REG_NODE_D_URL",
            weight: 2,
            capabilities: ["chat-store"],
            permissions: ["chat-write"],
          },
        })
        .where(eq(providerNodes.id, nodeD));
      const replaced = await refreshAppMeshContext(true);
      expect(replaced.registryVersion).not.toBe(retiredEmpty.registryVersion);
      expect(replaced.adapters.has(nodeD)).toBe(true);
      const eligibleAfter = new Set<string>();
      for (let i = 0; i < 100; i += 1) {
        eligibleAfter.add(explicitInitialNode(replaced, `after-add-${i}`));
      }
      expect(eligibleAfter.has(nodeD)).toBe(true);
      expect(eligibleAfter.has(nodeA)).toBe(true);
      expect(eligibleAfter.has(nodeB)).toBe(false);
      expect(eligibleAfter.has(nodeC)).toBe(false);

      // Existing ownership is still not moved by refreshes or new nodes.
      expect((await replaced.mesh.getPlacement(existingPartition))?.writerNodeId).toBe(
        nodeC,
      );
    });
  },
);
