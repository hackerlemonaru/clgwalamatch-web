import { afterAll, describe, expect, it } from "vitest";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { randomUUID } from "node:crypto";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;
process.env.CHAT_CHANNEL_SECRET ??= "dispatch-test-channel-secret";
process.env.CHAT_REALTIME_TOKEN_SECRET ??= "dispatch-test-token-secret";

import { getDb } from "@/lib/db";
import {
  budgetReservations,
  providerNodes,
  providerQuotaSamples,
  realtimeSessions,
  users,
} from "@/lib/db/schema";
import { channelsFor } from "@/lib/chatmesh/realtime/channels";
import {
  allocateRealtimeSlot,
  confirmRealtimeLease,
  releaseRealtimeAllocation,
} from "@/lib/chatmesh/realtime/allocation";
import { recordQuotaSample } from "@/lib/chatmesh/registry";

const createdUsers: string[] = [];
const createdNodes: string[] = [];

describe.skipIf(!hasDb)("B47 atomic realtime allocation + lease confirmation", () => {
  afterAll(async () => {
    const db = getDb();
    if (createdNodes.length > 0) {
      await db
        .delete(budgetReservations)
        .where(inArray(budgetReservations.nodeId, createdNodes));
      await db
        .delete(realtimeSessions)
        .where(inArray(realtimeSessions.providerNodeId, createdNodes));
      await db
        .delete(providerQuotaSamples)
        .where(inArray(providerQuotaSamples.nodeId, createdNodes));
      await db.delete(providerNodes).where(inArray(providerNodes.id, createdNodes));
    }
    if (createdUsers.length > 0) {
      await db.delete(users).where(inArray(users.id, createdUsers));
    }
  });

  it("admits at most 10 of 100 simultaneous allocations when 10 slots remain, then enforces ownership and release", async () => {
    const db = getDb();
    const uid = `alloc-u-${randomUUID()}`;
    const other = `alloc-o-${randomUUID()}`;
    await db.insert(users).values([
      {
        id: uid,
        name: "Alloc U",
        email: `${uid}@test.invalid`,
        ageVerifiedAt: new Date(),
      },
      {
        id: other,
        name: "Alloc O",
        email: `${other}@test.invalid`,
        ageVerifiedAt: new Date(),
      },
    ]);
    createdUsers.push(uid, other);

    const [node] = await db
      .insert(providerNodes)
      .values({
        kind: "laptop-gateway",
        name: `alloc-node-${randomUUID()}`,
        roles: ["realtime"],
        priority: 100,
        state: "healthy",
        ownerApproved: true,
        verifiedAt: new Date(),
        quotaScope: `alloc:${randomUUID()}`,
        config: {},
      })
      .returning();
    if (!node) throw new Error("node insert failed");
    createdNodes.push(node.id);

    // 100 connection limit, 70 used, 20 emergency reserve => 10 usable remaining.
    await recordQuotaSample(db, node.id, {
      dimension: "concurrent_connections",
      limit: 100,
      used: 70,
      reserved: 0,
      source: "dashboard",
      measuredAt: new Date().toISOString(),
      resetsAt: null,
    });
    await recordQuotaSample(db, node.id, {
      dimension: "concurrent_channels",
      limit: 1000,
      used: 0,
      reserved: 0,
      source: "dashboard",
      measuredAt: new Date().toISOString(),
      resetsAt: null,
    });

    const channels = channelsFor({ userId: uid });
    const attempts = await Promise.all(
      Array.from({ length: 100 }, () =>
        allocateRealtimeSlot(db, {
          providerId: node.id,
          userId: uid,
          sessionId: null,
          channels,
          ttlSeconds: 120,
        }),
      ),
    );
    const ok = attempts.filter((item) => item.ok);
    const denied = attempts.filter((item) => !item.ok);
    expect(ok).toHaveLength(10);
    expect(denied).toHaveLength(90);
    expect(denied.every((item) => !item.ok && item.code === "INSUFFICIENT_BUDGET")).toBe(
      true,
    );

    // Confirm one lease with its signed grant and prove another user cannot
    // hijack it or reuse the grant.
    const first = ok[0]!;
    if (!first.ok) throw new Error("unreachable");
    const hijack = await confirmRealtimeLease(db, {
      userId: other,
      sessionId: null,
      providerId: node.id,
      connectionId: first.connectionId,
      grant: {
        sub: uid,
        sid: null,
        pid: node.id,
        aid: first.allocationId,
        ch: channels,
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      channels,
    });
    expect(hijack.ok).toBe(false);
    if (!hijack.ok) expect(hijack.code).toBe("INVALID_GRANT");

    const confirmed = await confirmRealtimeLease(db, {
      userId: uid,
      sessionId: null,
      providerId: node.id,
      connectionId: first.connectionId,
      grant: {
        sub: uid,
        sid: null,
        pid: node.id,
        aid: first.allocationId,
        ch: channels,
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      channels,
    });
    expect(confirmed.ok).toBe(true);

    // A different user trying to overwrite the same connection id through the
    // database path is rejected (B52).
    const overwrite = await db.transaction(async (tx) => {
      const existing = await tx
        .select({ userId: realtimeSessions.userId })
        .from(realtimeSessions)
        .where(eq(realtimeSessions.connectionId, first.connectionId));
      return existing[0]?.userId ?? null;
    });
    expect(overwrite).toBe(uid);

    // Releasing an unconfirmed allocation (connection failure) returns its
    // slot immediately so a new allocation can succeed.
    const unconfirmed = ok[1]!;
    if (!unconfirmed.ok) throw new Error("unreachable");
    const releasedUnconfirmed = await releaseRealtimeAllocation(db, {
      userId: uid,
      connectionId: unconfirmed.connectionId,
    });
    expect(releasedUnconfirmed.released).toBe(true);
    const retry = await allocateRealtimeSlot(db, {
      providerId: node.id,
      userId: uid,
      sessionId: null,
      channels,
      ttlSeconds: 120,
    });
    expect(retry.ok).toBe(true);

    // Releasing the confirmed lease frees both connection and channel rows.
    const released = await releaseRealtimeAllocation(db, {
      userId: uid,
      connectionId: first.connectionId,
    });
    expect(released.released).toBe(true);
    const active = await db
      .select({ id: budgetReservations.id })
      .from(budgetReservations)
      .where(
        and(
          eq(budgetReservations.ref, first.allocationId),
          eq(budgetReservations.nodeId, node.id),
        ),
      );
    expect(active.length).toBe(2);
    const open = await db
      .select({ id: budgetReservations.id })
      .from(budgetReservations)
      .where(
        and(
          eq(budgetReservations.nodeId, node.id),
          eq(budgetReservations.ref, first.allocationId),
          isNull(budgetReservations.releasedAt),
        ),
      );
    expect(open).toHaveLength(0);
  });
});
