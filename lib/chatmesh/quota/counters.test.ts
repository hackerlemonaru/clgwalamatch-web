import { afterAll, describe, expect, it } from "vitest";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { registerNode } from "@/lib/chatmesh/registry";
import {
  incrementUsageCounter,
  readDurableMonthlyUsage,
  recordMonthlyActiveUser,
  usagePeriodStart,
  USAGE_DIMENSIONS,
} from "./counters";

const createdNodes: string[] = [];

afterAll(async () => {
  if (!hasDb) return;
  for (const id of createdNodes) {
    await getDb().delete(providerNodes).where(eq(providerNodes.id, id));
  }
});

import { eq } from "drizzle-orm";

describe.skipIf(!hasDb)("durable monthly provider usage counters", () => {
  it("starts the usage period at the UTC month boundary", () => {
    expect(usagePeriodStart(new Date("2026-12-22T23:59:59Z")).toISOString()).toBe(
      "2026-12-01T00:00:00.000Z",
    );
  });

  it("accumulates operations and distinct monthly users idempotently", async () => {
    const db = getDb();
    const node = await registerNode(
      db,
      {
        kind: "supabase",
        name: `quota-counter-${crypto.randomUUID()}`,
        roles: ["realtime"],
        quotaScope: "counter-test",
        ownerApproved: true,
      },
      "test@example.com",
      "counter test",
    );
    createdNodes.push(node.id);
    const period = new Date("2026-12-01T00:00:00.000Z");

    await incrementUsageCounter(db, {
      nodeId: node.id,
      dimension: USAGE_DIMENSIONS.publishOperations,
      amount: 2,
      periodStart: period,
    });
    await incrementUsageCounter(db, {
      nodeId: node.id,
      dimension: USAGE_DIMENSIONS.publishOperations,
      amount: 3,
      periodStart: period,
    });
    await incrementUsageCounter(db, {
      nodeId: node.id,
      dimension: USAGE_DIMENSIONS.deliveryOperations,
      amount: 4,
      periodStart: period,
    });
    await incrementUsageCounter(db, {
      nodeId: node.id,
      dimension: USAGE_DIMENSIONS.publishRetries,
      amount: 1,
      periodStart: period,
    });
    await incrementUsageCounter(db, {
      nodeId: node.id,
      dimension: USAGE_DIMENSIONS.connectionAllocations,
      amount: 2,
      periodStart: period,
    });
    await recordMonthlyActiveUser(db, {
      nodeId: node.id,
      userId: "user-a",
      periodStart: period,
    });
    await recordMonthlyActiveUser(db, {
      nodeId: node.id,
      userId: "user-a",
      periodStart: period,
    });
    await recordMonthlyActiveUser(db, {
      nodeId: node.id,
      userId: "user-b",
      periodStart: period,
    });
    // A previous month must not leak into the current month.
    await incrementUsageCounter(db, {
      nodeId: node.id,
      dimension: USAGE_DIMENSIONS.publishOperations,
      amount: 99,
      periodStart: new Date("2026-11-01T00:00:00.000Z"),
    });
    // A mid-month timestamp (for example an allocation time) normalizes to the
    // same UTC month row and must not create a second monthly bucket.
    await incrementUsageCounter(db, {
      nodeId: node.id,
      dimension: USAGE_DIMENSIONS.connectionAllocations,
      amount: 3,
      periodStart: new Date("2026-12-22T17:41:48.898Z"),
    });
    await recordMonthlyActiveUser(db, {
      nodeId: node.id,
      userId: "user-a",
      periodStart: new Date("2026-12-22T17:41:48.898Z"),
    });
    await recordMonthlyActiveUser(db, {
      nodeId: node.id,
      userId: "user-c",
      periodStart: new Date("2026-12-22T17:45:00.000Z"),
    });

    const usage = await readDurableMonthlyUsage(
      db as unknown as Parameters<typeof readDurableMonthlyUsage>[0],
      node.id,
      new Date("2026-12-22T12:00:00.000Z"),
    );
    expect(usage.publishOperations).toBe(5);
    expect(usage.deliveryOperations).toBe(4);
    expect(usage.publishRetries).toBe(1);
    expect(usage.connectionAllocations).toBe(5);
    expect(usage.mauMonth).toBe(3);
  });
});
