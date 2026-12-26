import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);
if (hasDb) process.env.DATABASE_URL = TEST_DB;

process.env.CHAT_CHANNEL_SECRET ??= "telemetry-test-channel-secret";
process.env.CHAT_REALTIME_TOKEN_SECRET ??= "telemetry-test-token-secret";
process.env.TEST_ABLY_KEY = "testapp.key1:telemetry-test-secret";
process.env.TEST_LAPTOP_SECRET = "telemetry-test-node-secret";

import { getDb } from "@/lib/db";
import { nodeTelemetry, providerNodes, users } from "@/lib/db/schema";
import {
  recordQuotaSample,
  registerNode,
  transitionNode,
  verifyNode,
} from "@/lib/chatmesh/registry";
import {
  buildRealtimeClientConfig,
  resetRealtimeConfigCache,
} from "@/lib/chatmesh/realtime/select";
import { activePublishers } from "@/lib/chatmesh/realtime/dispatch";

const createdNodeIds: string[] = [];
const createdUserIds: string[] = [];

async function addNode(input: {
  kind: string;
  name: string;
  priority: number;
  secretRef: string;
  endpoint?: string | null;
  config?: Record<string, unknown>;
}) {
  const db = getDb();
  let node = await registerNode(
    db,
    {
      kind: input.kind,
      name: `${input.name}-${crypto.randomUUID()}`,
      roles: ["realtime"],
      priority: input.priority,
      quotaScope: `test:${input.name}`,
      secretRef: input.secretRef,
      endpoint: input.endpoint ?? null,
      config: input.config ?? {},
      ownerApproved: true,
    },
    "owner@example.com",
    "telemetry selection test",
  );
  createdNodeIds.push(node.id);
  for (const to of ["verifying", "healthy"] as const) {
    if (to === "healthy") {
      const verified = await verifyNode(db, {
        id: node.id,
        actor: "owner@example.com",
        checks: ["test"],
      });
      if (!verified.ok) throw new Error(`verify failed: ${verified.code}`);
      node = verified.node;
    }
    const moved = await transitionNode(db, {
      id: node.id,
      to,
      expectedVersion: node.version,
      actor: "owner@example.com",
      reason: "test",
    });
    if (!moved.ok) throw new Error(`transition failed: ${moved.code}`);
    node = moved.node;
  }
  return node;
}

describe.skipIf(!hasDb)(
  "NOVA telemetry affects realtime placement (local Postgres)",
  () => {
    beforeEach(() => {
      resetRealtimeConfigCache();
    });

    afterAll(async () => {
      if (createdNodeIds.length > 0) {
        await getDb()
          .delete(providerNodes)
          .where(inArray(providerNodes.id, createdNodeIds));
      }
      if (createdUserIds.length > 0) {
        await getDb().delete(users).where(inArray(users.id, createdUserIds));
      }
      resetRealtimeConfigCache();
    });

    it("deprioritizes a laptop under defer_optional_jobs and excludes it under reduce_new_workloads", async () => {
      const db = getDb();
      // Isolate selection to this test's nodes: park every other realtime node.
      await db
        .update(providerNodes)
        .set({ state: "draining" })
        .where(eq(providerNodes.kind, "ably"));
      await db
        .update(providerNodes)
        .set({ state: "draining" })
        .where(eq(providerNodes.kind, "supabase"));

      const userId = `telemetry-user-${crypto.randomUUID()}`;
      await db
        .insert(users)
        .values({ id: userId, name: "Telemetry User", email: `${userId}@test.invalid` });
      createdUserIds.push(userId);

      const ably = await addNode({
        kind: "ably",
        name: "ably-telemetry",
        priority: 100,
        secretRef: "TEST_ABLY_KEY",
      });
      const laptop = await addNode({
        kind: "laptop-gateway",
        name: "laptop-telemetry",
        priority: 130,
        secretRef: "TEST_LAPTOP_SECRET",
        endpoint: "https://laptop.example.com",
        config: { wsUrl: "wss://laptop.example.com/ws" },
      });

      // Fresh telemetry: laptop is first because its priority is higher.
      await db.insert(nodeTelemetry).values({
        nodeId: laptop.id,
        capturedAt: new Date(),
        state: "healthy",
        payload: {
          nova: { deferOptionalJobs: false, reduceNewWorkloads: false },
          network: { gatewayReachable: true },
        },
      });
      expect(
        (await buildRealtimeClientConfig({ userId })).providers.map((p) => p.id),
      ).toEqual([laptop.id, ably.id]);

      // defer_optional_jobs: healthy cloud provider moves ahead of the laptop.
      await db.insert(nodeTelemetry).values({
        nodeId: laptop.id,
        capturedAt: new Date(Date.now() + 1000),
        state: "warning",
        payload: {
          nova: { deferOptionalJobs: true, reduceNewWorkloads: false },
          network: { gatewayReachable: true },
        },
      });
      resetRealtimeConfigCache();
      expect(
        (await buildRealtimeClientConfig({ userId })).providers.map((p) => p.id),
      ).toEqual([ably.id, laptop.id]);

      // reduce_new_workloads: no new realtime session assigned to the laptop.
      await db.insert(nodeTelemetry).values({
        nodeId: laptop.id,
        capturedAt: new Date(Date.now() + 2000),
        state: "draining",
        payload: {
          nova: { deferOptionalJobs: true, reduceNewWorkloads: true },
          network: { gatewayReachable: true },
        },
      });
      resetRealtimeConfigCache();
      expect(
        (await buildRealtimeClientConfig({ userId })).providers.map((p) => p.id),
      ).toEqual([ably.id]);

      // Outbox publishers also skip quota-drained and deferred nodes.
      await db.delete(nodeTelemetry).where(eq(nodeTelemetry.nodeId, laptop.id));
      let publishers = await activePublishers();
      expect(publishers.map((p) => p.name)).toContain("laptop-gateway");
      expect(publishers.some((p) => p.name.startsWith("ably:"))).toBe(true);

      await recordQuotaSample(db, laptop.id, {
        dimension: "concurrent_connections",
        limit: 200,
        used: 195,
        reserved: 0,
        source: "dashboard",
        measuredAt: new Date().toISOString(),
        resetsAt: null,
      });
      publishers = await activePublishers();
      expect(publishers.map((p) => p.name)).not.toContain("laptop-gateway");
      expect(createdNodeIds).toContain(laptop.id);
    });
  },
);
