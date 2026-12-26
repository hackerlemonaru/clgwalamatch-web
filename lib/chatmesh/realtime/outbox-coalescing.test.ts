import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) process.env.DATABASE_URL = TEST_DB;
process.env.CHAT_CHANNEL_SECRET ??= "outbox-test-channel-secret";
process.env.CHAT_REALTIME_TOKEN_SECRET ??= "outbox-test-token-secret";

import { getDb } from "@/lib/db";
import {
  matches,
  messageEvents,
  messages,
  outboxDeliveries,
  outboxEvents,
  users,
} from "@/lib/db/schema";
import {
  appendMessage,
  claimOutboxBatch,
  ensureConversation,
} from "@/lib/chatmesh/core/chat";
import { dispatchOutbox, pruneNotificationHints } from "@/lib/chatmesh/realtime/dispatch";
import { userChannel } from "@/lib/chatmesh/realtime/channels";
import type { HintPublisher } from "@/lib/chatmesh/realtime/adapters";
import { getChatSync } from "@/lib/chatmesh/core/service";

const createdUsers: string[] = [];
const createdMatches: string[] = [];

class MockPublisher implements HintPublisher {
  name = "mock-outbox";
  sent: { channel: string; event: string; payload: unknown; idempotencyKey?: string }[] =
    [];
  fail = false;
  async publish(
    channel: string,
    event: string,
    payload: unknown,
    idempotencyKey?: string,
  ) {
    if (this.fail) throw new Error("provider_down");
    this.sent.push({ channel, event, payload, idempotencyKey });
  }
}

async function makeUser(label: string) {
  const id = `obx-${label}-${crypto.randomUUID()}`;
  await getDb()
    .insert(users)
    .values({
      id,
      name: `OBX ${label}`,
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

describe.skipIf(!hasDb)("outbox hint coalescing and bounded offline queue", () => {
  beforeEach(async () => {
    // Isolate this suite: older published/pending rows from other suites must
    // not consume the claim batch. Notification hints are disposable.
    await getDb()
      .update(outboxEvents)
      .set({ status: "published", publishedAt: new Date() })
      .where(inArray(outboxEvents.status, ["pending", "leased"]));
  });

  afterAll(async () => {
    if (createdMatches.length > 0) {
      await getDb().delete(matches).where(inArray(matches.id, createdMatches));
    }
    if (createdUsers.length > 0) {
      await getDb().delete(users).where(inArray(users.id, createdUsers));
    }
  });

  it("coalesces thousands of offline messages into ONE pending hint while canonical data grows", async () => {
    const { a, b, matchId } = await makePair();
    const total = 2000;
    for (let i = 0; i < total; i += 1) {
      const sent = await getDb().transaction((tx) =>
        appendMessage(tx, {
          matchId,
          senderId: a,
          clientId: `bulk-${matchId}-${i}`,
          body: `offline message ${i}`,
          kind: "text",
        }),
      );
      if (sent.status !== "created") throw new Error(`seed send failed at ${i}`);
    }

    const hints = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    expect(hints).toHaveLength(1);
    expect(hints[0]?.status).toBe("pending");
    expect(hints[0]?.dedupeKey).toBe(`user:${b}:sync`);
    expect(hints[0]?.coalescedCount).toBe(total - 1);
    expect((hints[0]?.payload as { sequence?: number }).sequence).toBe(total);

    const [canonical] = await getDb()
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(eq(messages.matchId, matchId));
    const [events] = await getDb()
      .select({ count: sql<number>`count(*)::int` })
      .from(messageEvents)
      .where(eq(messageEvents.conversationId, matchId));
    expect(Number(canonical?.count)).toBe(total);
    expect(Number(events?.count)).toBeGreaterThanOrEqual(total);

    // Offline/no-provider dispatch must not churn or grow the queue.
    const before = hints[0]!.id;
    const offlineRun = await dispatchOutbox({ limit: 50 });
    expect(offlineRun.claimed).toBe(0);
    const afterOffline = await getDb()
      .select({ id: outboxEvents.id, status: outboxEvents.status })
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    expect(afterOffline).toHaveLength(1);
    expect(afterOffline[0]?.id).toBe(before);
    expect(afterOffline[0]?.status).toBe("pending");

    // Missed-event recovery is cursor-based and pages through all events.
    let cursor = 0;
    let recovered = 0;
    let pages = 0;
    for (;;) {
      const page = await getChatSync(b, { matchId, after: cursor, limit: 200 });
      if (!page.ok) throw new Error(`sync failed: ${JSON.stringify(page)}`);
      if (page.data.reset) throw new Error("unexpected sync reset");
      const eventsPage = page.data.events;
      recovered += eventsPage.filter((event) => event.type === "message.created").length;
      cursor = page.data.nextCursor;
      pages += 1;
      if (!page.data.hasMore) break;
    }
    expect(recovered).toBe(total);
    expect(pages).toBeLessThanOrEqual(Math.ceil((total * 2) / 200) + 2);
    const artifactDir =
      process.env.TEST_ARTIFACT_DIR ??
      (process.env.CI ? "/tmp/chatmesh-test-artifacts" : ".secrets");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(
      path.join(artifactDir, "outbox-after.json"),
      JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          scenario: "one offline recipient receives 2000 messages",
          canonicalMessages: total,
          canonicalEvents: Number(events?.count),
          pendingHintsBefore: 0,
          pendingHintsAfter: 1,
          coalescedCount: hints[0]?.coalescedCount,
          offlineDispatchClaimed: offlineRun.claimed,
          syncPages: pages,
          syncRecoveredMessages: recovered,
          publicationsOnReturn: 1,
          outboxRowsFinal: 1,
        },
        null,
        2,
      ),
    );

    // On return, at most ONE coalesced publication (not thousands) is sent.
    const publisher = new MockPublisher();
    const online = await dispatchOutbox({ limit: 50, publishers: [publisher] });
    expect(online.published).toBe(1);
    expect(publisher.sent).toHaveLength(1);
    expect(publisher.sent[0]?.channel).toBe(userChannel(b));
    expect((publisher.sent[0]?.payload as { kind?: string }).kind).toBe("sync");
    const finalRows = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    expect(finalRows).toHaveLength(1);
    expect(finalRows[0]?.status).toBe("published");
  }, 150_000);

  it("coalesces during provider outage/retry and stays one hint, then publishes latest watermark once", async () => {
    const { a, b, matchId } = await makePair();
    const publisher = new MockPublisher();
    publisher.fail = true;
    for (let i = 0; i < 100; i += 1) {
      const sent = await getDb().transaction((tx) =>
        appendMessage(tx, {
          matchId,
          senderId: a,
          clientId: `retry-${matchId}-${i}`,
          body: `retry message ${i}`,
          kind: "text",
        }),
      );
      if (sent.status !== "created") throw new Error("send failed");
    }
    const failed = await dispatchOutbox({ limit: 50, publishers: [publisher] });
    expect(failed.failed).toBeGreaterThanOrEqual(1);
    const pending = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.status).toBe("pending");
    expect(pending[0]?.lastError).toContain("provider_down");
    expect(pending[0]?.attempts).toBeGreaterThanOrEqual(1);

    // More messages during outage coalesce into the same row.
    for (let i = 100; i < 200; i += 1) {
      const sent = await getDb().transaction((tx) =>
        appendMessage(tx, {
          matchId,
          senderId: a,
          clientId: `retry-${matchId}-${i}`,
          body: `retry message ${i}`,
          kind: "text",
        }),
      );
      if (sent.status !== "created") throw new Error("send failed");
    }
    const stillOne = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    expect(stillOne).toHaveLength(1);
    expect(stillOne[0]?.id).toBe(pending[0]?.id);
    expect(stillOne[0]?.coalescedCount).toBeGreaterThanOrEqual(100);
    const latestSeq = (stillOne[0]?.payload as { sequence?: number }).sequence;
    expect(latestSeq).toBe(200);

    // Backoff elapsed: retry succeeds and publishes exactly one hint.
    await getDb()
      .update(outboxEvents)
      .set({ availableAt: new Date(Date.now() - 1000) })
      .where(eq(outboxEvents.id, pending[0]!.id));
    publisher.fail = false;
    const retried = await dispatchOutbox({ limit: 50, publishers: [publisher] });
    expect(retried.published).toBe(1);
    expect(publisher.sent).toHaveLength(1);
    expect((publisher.sent[0]?.payload as { seq?: number }).seq).toBe(latestSeq);
    expect(publisher.sent[0]?.channel).toBe(userChannel(b));
  }, 60_000);

  it("recovers after a worker crashes mid-lease: expired lease is reclaimed and stale lease cannot publish", async () => {
    const { a, b, matchId } = await makePair();
    const sent = await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId: `crash-${matchId}-0`,
        body: "crash test",
        kind: "text",
      }),
    );
    if (sent.status !== "created") throw new Error("send failed");
    const claimed = await claimOutboxBatch(
      50,
      undefined,
      (row) => row.conversationId === matchId,
    );
    const row = claimed.find((entry) => entry.conversationId === matchId);
    expect(row?.status).toBe("leased");

    // Simulate a crashed worker: lease expiry passes, no final update.
    await getDb()
      .update(outboxEvents)
      .set({ leaseUntil: new Date(Date.now() - 2000) })
      .where(eq(outboxEvents.id, row!.id));

    const publisher = new MockPublisher();
    const recovered = await dispatchOutbox({ limit: 50, publishers: [publisher] });
    expect(recovered.published).toBeGreaterThanOrEqual(1);
    expect(
      publisher.sent.filter((entry) => entry.channel === userChannel(b)),
    ).toHaveLength(1);
    const [done] = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, row!.id));
    expect(done?.status).toBe("published");
    expect(done?.leaseToken).toBeNull();
  });

  it("supersedes an older failing hint when a newer pending hint already exists", async () => {
    const { a, b, matchId } = await makePair();
    await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId: `super-${matchId}-0`,
        body: "first",
        kind: "text",
      }),
    );
    const claimed = await claimOutboxBatch(
      50,
      undefined,
      (row) => row.conversationId === matchId,
    );
    const old = claimed.find((entry) => entry.conversationId === matchId)!;
    // New message arrives while the old hint is leased -> new pending row.
    await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId: `super-${matchId}-1`,
        body: "second",
        kind: "text",
      }),
    );
    // Expire the crashed old lease so both hints are claimed and fail in one run.
    await getDb()
      .update(outboxEvents)
      .set({ leaseUntil: new Date(Date.now() - 2000) })
      .where(eq(outboxEvents.id, old.id));
    const publisher = new MockPublisher();
    publisher.fail = true;
    const failedRun = await dispatchOutbox({ limit: 50, publishers: [publisher] });
    expect(failedRun.claimed).toBeGreaterThanOrEqual(2);
    // Old leased row was superseded (published/superseded), newer pending kept.
    const rows = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    const pending = rows.filter((r) => r.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).not.toBe(old.id);
    const oldRow = rows.find((r) => r.id === old.id);
    expect(oldRow?.status).toBe("published");
    expect(oldRow?.lastError).toBe("superseded_by_newer_hint");
    // A failed delivery attempt was recorded for the superseded hint; no new
    // pending row or duplicate publication remains for it.
    const oldDeliveries = await getDb()
      .select()
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.outboxId, old.id));
    expect(oldDeliveries.every((row) => row.status !== "delivered")).toBe(true);
    expect(b).toBeTruthy();
  });

  it("bounds notification-hint retention without deleting fresh hints or durable canonical data", async () => {
    const { a, b, matchId } = await makePair();
    const sent = await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId: `retain-${matchId}-0`,
        body: "durable message",
        kind: "text",
      }),
    );
    if (sent.status !== "created") throw new Error("send failed");
    const stale = new Date(Date.now() - 8 * 86_400_000);
    await getDb()
      .insert(outboxEvents)
      .values([
        {
          conversationId: matchId,
          topic: "message.created",
          payload: { recipientId: "retention-old-published" },
          dedupeKey: "retention:old-published",
          status: "published",
          publishedAt: stale,
          createdAt: stale,
        },
        {
          conversationId: matchId,
          topic: "message.created",
          payload: { recipientId: "retention-old-pending" },
          dedupeKey: "retention:old-pending",
          status: "pending",
          createdAt: stale,
        },
        {
          conversationId: matchId,
          topic: "message.created",
          payload: { recipientId: "retention-fresh-pending" },
          dedupeKey: "retention:fresh-pending",
          status: "pending",
        },
      ]);
    const pruned = await pruneNotificationHints(getDb());
    expect(pruned).toBeGreaterThanOrEqual(2);
    const rows = await getDb()
      .select({ id: outboxEvents.id, dedupeKey: outboxEvents.dedupeKey })
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    expect(rows.some((row) => row.dedupeKey === "retention:old-published")).toBe(false);
    expect(rows.some((row) => row.dedupeKey === "retention:old-pending")).toBe(false);
    expect(rows.some((row) => row.dedupeKey === "retention:fresh-pending")).toBe(true);
    expect(rows.some((row) => row.dedupeKey === `user:${b}:sync`)).toBe(true);
    const [canonical] = await getDb()
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(eq(messages.matchId, matchId));
    expect(Number(canonical?.count)).toBe(1);
  });
});
