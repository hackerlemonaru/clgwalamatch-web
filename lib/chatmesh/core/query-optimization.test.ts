import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { inArray, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import { matches, users } from "@/lib/db/schema";
import { resetDbMetrics, snapshotDbMetrics, withDbFeature } from "@/lib/db/metrics";
import { ensureConversation } from "@/lib/chatmesh/core/chat";
import {
  getChatSync,
  sendChatMessage,
  updateChatReceipt,
} from "@/lib/chatmesh/core/service";
import { dispatchOutbox } from "@/lib/chatmesh/realtime/dispatch";
import { buildCheckpointManifest } from "@/scripts/chatmesh/backup-lib";
import {
  recordProviderDelivery,
  resetProviderMetrics,
  snapshotProviderMetrics,
} from "@/lib/chatmesh/infra/provider-metrics";

const createdUsers: string[] = [];
const createdMatches: string[] = [];

async function makeUser(label: string): Promise<string> {
  const id = `qopt-${label}-${crypto.randomUUID()}`;
  await getDb()
    .insert(users)
    .values({
      id,
      name: `Qopt ${label}`,
      email: `${id}@test.invalid`,
      ageVerifiedAt: new Date(),
      accountStatus: "active",
    });
  createdUsers.push(id);
  return id;
}

async function makePair() {
  const a = await makeUser("a");
  const b = await makeUser("b");
  const [userA, userB] = a < b ? [a, b] : [b, a];
  const [row] = await getDb()
    .insert(matches)
    .values({ userA, userB })
    .returning({ id: matches.id });
  if (!row) throw new Error("match insert failed");
  createdMatches.push(row.id);
  await getDb().transaction((tx) =>
    ensureConversation(tx, { matchId: row.id, userA, userB }),
  );
  return { a, b, matchId: row.id };
}

describe("provider success metrics", () => {
  it("tracks real publish success/failure without unbounded growth", () => {
    resetProviderMetrics();
    recordProviderDelivery("ably", { ok: true, latencyMs: 40 });
    recordProviderDelivery("ably", { ok: true, latencyMs: 60 });
    recordProviderDelivery("ably", { ok: false, latencyMs: 100, error: "timeout" });
    const ably = snapshotProviderMetrics().ably;
    expect(ably).toMatchObject({
      attempts: 3,
      successes: 2,
      failures: 1,
      lastError: "timeout",
    });
    expect(ably!.successRate).toBeCloseTo(2 / 3);
    expect(ably!.averageLatencyMs).toBe(67);
    for (let i = 0; i < 150; i += 1) {
      recordProviderDelivery(`provider-${i}`, { ok: true, latencyMs: 1 });
    }
    expect(Object.keys(snapshotProviderMetrics()).length).toBe(100);
  });
});

describe.skipIf(!hasDb)("P1 measured query optimization (baseline vs optimized)", () => {
  const measured: Record<string, { baseline: number; optimized: number; path: string }> =
    {};

  beforeAll(async () => {
    await getDb()
      .select({ one: sql`1` })
      .from(users)
      .limit(1);
  });

  afterAll(async () => {
    if (createdMatches.length > 0) {
      await getDb().delete(matches).where(inArray(matches.id, createdMatches));
    }
    if (createdUsers.length > 0) {
      await getDb().delete(users).where(inArray(users.id, createdUsers));
    }
    const artifactDir =
      process.env.TEST_ARTIFACT_DIR ??
      (process.env.CI ? "/tmp/chatmesh-test-artifacts" : ".secrets");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(
      path.join(artifactDir, "query-optimization-measurements.json"),
      JSON.stringify(measured, null, 2),
    );
  });

  function featureQueries(label: string, feature: string): number {
    const snapshot = snapshotDbMetrics();
    const queries = snapshot.byFeature[feature]?.queries ?? 0;
    console.log(`${label}: ${queries} queries (feature ${feature})`);
    return queries;
  }

  it("reduces message send, receipts, sync and outbox queries", async () => {
    const { a, b, matchId } = await makePair();

    resetDbMetrics();
    const sent = await withDbFeature("message_sending", () =>
      sendChatMessage(a, { matchId, clientId: crypto.randomUUID(), body: "measure" }),
    );
    expect(sent.ok).toBe(true);
    const messageQueries = featureQueries("message_sending", "message_sending");
    measured.messageSending = {
      baseline: 14,
      optimized: messageQueries,
      path: "sendChatMessage (legacy DB transaction; message + event + inbox pair + outbox)",
    };
    expect(messageQueries).toBeLessThanOrEqual(11);

    resetDbMetrics();
    const sync = await withDbFeature("message_recovery", () =>
      getChatSync(b, { matchId, after: 0 }),
    );
    expect(sync.ok).toBe(true);
    const syncQueries = featureQueries("message_recovery", "message_recovery");
    measured.sync = {
      baseline: 3,
      optimized: syncQueries,
      path: "getChatSync (membership + stream join, then events)",
    };
    expect(syncQueries).toBeLessThanOrEqual(2);

    resetDbMetrics();
    const receipt = await withDbFeature("receipts", () =>
      updateChatReceipt(b, { matchId, kind: "read", sequence: 1 }),
    );
    expect(receipt.ok).toBe(true);
    const receiptQueries = featureQueries("receipts", "receipts");
    measured.receipts = {
      baseline: 15,
      optimized: receiptQueries,
      path: "updateChatReceipt read watermark (combined stream/inbox load, set-based unread, coalesced outbox)",
    };
    expect(receiptQueries).toBeLessThanOrEqual(10);

    // Leave the outbox rows pending, then drain with zero providers injected
    // (the measured no-adapter path: set-based claim + set-based release).
    resetDbMetrics();
    const dispatched = await withDbFeature("outbox_processing", () =>
      dispatchOutbox({ limit: 50, publishers: [] }),
    );
    expect(dispatched.claimed).toBeGreaterThanOrEqual(1);
    expect(dispatched.failed).toBeGreaterThanOrEqual(1);
    const outboxQueries = featureQueries("outbox_processing", "outbox_processing");
    measured.outbox = {
      baseline: 10,
      optimized: outboxQueries,
      path: "dispatchOutbox with no eligible adapter (batched claim + batched backoff release)",
    };
    expect(outboxQueries).toBeLessThanOrEqual(5);
  });

  it("reduces checkpoint backup queries with set-based counts and checksums", async () => {
    const localQueries = { count: 0 };
    // Same debug/metric hook as scripts/chatmesh/backup.ts.
    const { recordDbQuery, resetDbMetrics: resetM } = await import("@/lib/db/metrics");
    const measuringClient = postgres(TEST_DB, {
      max: 1,
      fetch_types: false,
      prepare: false,
      debug: () => {
        localQueries.count += 1;
        recordDbQuery();
      },
    });
    try {
      resetM();
      const manifest = await withDbFeature("backup", () =>
        buildCheckpointManifest(measuringClient as never, new Date()),
      );
      expect(manifest.tables.length).toBeGreaterThan(10);
      expect(Object.keys(manifest.checksums).length).toBeGreaterThanOrEqual(10);
      const backupQueries = featureQueries("backup_checkpoint", "backup");
      measured.backup = {
        baseline: 127,
        optimized: localQueries.count,
        path: "buildCheckpointManifest (set-based counts, one-snapshot critical checksums, combined watermarks)",
      };
      expect(backupQueries).toBeGreaterThanOrEqual(localQueries.count);
      expect(localQueries.count).toBeLessThanOrEqual(20);
    } finally {
      await measuringClient.end();
    }
  });
});
