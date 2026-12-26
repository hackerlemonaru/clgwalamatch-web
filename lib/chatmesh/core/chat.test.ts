import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);

if (hasDb) {
  process.env.DATABASE_URL = TEST_DB;
}

// Imported after the guard; getDb() is lazy so nothing connects at import time.
import { getDb } from "@/lib/db";
import {
  anonThreads,
  attachmentIntents,
  blocks,
  conversationInbox,
  conversationStreams,
  deletionJobs,
  matches,
  messageEvents,
  messages,
  outboxEvents,
  photos,
  profiles,
  users,
} from "@/lib/db/schema";
import {
  appendMessage,
  deleteMessage,
  editMessage,
  ensureConversation,
  hideMessage,
  historyPage,
  rebuildInboxForMatch,
  syncConversation,
  updateReceipt,
} from "@/lib/chatmesh/core/chat";
import { canViewMedia } from "@/lib/media/access";
import { resetDisposableConversation } from "@/lib/chatmesh/testing/fixture-cleanup";

const createdUsers: string[] = [];
const createdMatches: string[] = [];

async function makeUser(label: string): Promise<string> {
  const id = `t-${label}-${crypto.randomUUID()}`;
  await getDb()
    .insert(users)
    .values({
      id,
      name: `Test ${label}`,
      email: `${id}@test.invalid`,
      ageVerifiedAt: new Date(),
      accountStatus: "active",
    });
  createdUsers.push(id);
  return id;
}

async function makeMatch(userA: string, userB: string): Promise<string> {
  const [a, b] = userA < userB ? [userA, userB] : [userB, userA];
  const [row] = await getDb()
    .insert(matches)
    .values({ userA: a, userB: b })
    .returning({ id: matches.id });
  if (!row) throw new Error("match insert failed");
  createdMatches.push(row.id);
  await getDb().transaction((tx) =>
    ensureConversation(tx, { matchId: row.id, userA: a, userB: b }),
  );
  return row.id;
}

async function makePair() {
  const a = await makeUser("a");
  const b = await makeUser("b");
  const matchId = await makeMatch(a, b);
  return { a, b, matchId };
}

function send(matchId: string, senderId: string, body: string, clientId?: string) {
  const id = clientId ?? crypto.randomUUID();
  return getDb().transaction((tx) =>
    appendMessage(tx, { matchId, senderId, clientId: id, body, kind: "text" }),
  );
}

describe.skipIf(!hasDb)("chat durability (local Postgres)", () => {
  beforeAll(async () => {
    // Fail fast if the test database has not been migrated.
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
    // no explicit client shutdown: vitest exits the worker
  });

  it("100 concurrent duplicate sends return the exact same canonical ACK", async () => {
    const { a, matchId } = await makePair();
    const clientId = crypto.randomUUID();
    const results = await Promise.all(
      Array.from({ length: 100 }, () => send(matchId, a, "hello once", clientId)),
    );

    const ids = new Set(
      results.map((result) =>
        result.status === "created" || result.status === "duplicate"
          ? result.message.id
          : "ERR",
      ),
    );
    expect(results.every((r) => r.status === "created" || r.status === "duplicate")).toBe(
      true,
    );
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.status === "created")).toHaveLength(1);

    const rows = await getDb()
      .select()
      .from(messages)
      .where(eq(messages.matchId, matchId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sequence).toBe(1);
    expect(rows[0]?.clientId).toBe(clientId);

    const events = await getDb()
      .select()
      .from(messageEvents)
      .where(eq(messageEvents.conversationId, matchId));
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("message.created");

    const outbox = await getDb()
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.conversationId, matchId));
    expect(outbox).toHaveLength(1);
  });

  it("rejects a retry with the same client id but different payload", async () => {
    const { a, matchId } = await makePair();
    const clientId = crypto.randomUUID();
    const first = await send(matchId, a, "original", clientId);
    expect(first.status).toBe("created");

    const retry = await send(matchId, a, "changed", clientId);
    expect(retry.status).toBe("conflict");

    const rows = await getDb()
      .select()
      .from(messages)
      .where(eq(messages.matchId, matchId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toBe("original");
  });

  it("allocates contiguous unique sequences under concurrent distinct sends", async () => {
    const { a, b, matchId } = await makePair();
    const sends = Array.from({ length: 40 }, (_, index) =>
      send(matchId, index % 2 === 0 ? a : b, `m${index}`),
    );
    const results = await Promise.all(sends);
    expect(results.every((r) => r.status === "created")).toBe(true);

    const sequences = results
      .map((r) => (r.status === "created" ? r.message.sequence : -1))
      .sort((x, y) => x - y);
    expect(sequences).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));

    const [stream] = await getDb()
      .select()
      .from(conversationStreams)
      .where(eq(conversationStreams.conversationId, matchId));
    expect(Number(stream?.lastSequence)).toBe(40);

    const events = await getDb()
      .select({ seq: messageEvents.sequence })
      .from(messageEvents)
      .where(eq(messageEvents.conversationId, matchId))
      .orderBy(messageEvents.sequence);
    expect(events.map((event) => Number(event.seq))).toEqual(sequences);
  });

  it("edits with revision CAS and deletes with a tombstone and a durable object job", async () => {
    const { a, matchId } = await makePair();
    const clientId = crypto.randomUUID();
    const mediaKey = `chat/${a}/${crypto.randomUUID()}.jpg`;
    await getDb()
      .insert(attachmentIntents)
      .values({
        userId: a,
        objectKey: mediaKey,
        kind: "image",
        expectedMime: "image/jpeg",
        expectedSize: 1234,
        status: "complete",
        expiresAt: new Date(Date.now() + 60_000),
        completedAt: new Date(),
      });

    const created = await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId,
        body: "caption",
        kind: "image",
        mediaKey,
        mediaMime: "image/jpeg",
      }),
    );
    if (created.status !== "created") throw new Error("seed send failed");
    const id = created.message.id;

    // Attachment keys are single-use: a second message cannot reuse the key.
    const reuse = await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId: crypto.randomUUID(),
        body: "again",
        kind: "image",
        mediaKey,
        mediaMime: "image/jpeg",
      }),
    );
    expect(reuse.status).toBe("invalid_attachment");

    const wrongRev = await getDb().transaction((tx) =>
      editMessage(tx, { messageId: id, senderId: a, body: "new", expectedRevision: 99 }),
    );
    expect(wrongRev.status).toBe("conflict");

    const edited = await getDb().transaction((tx) =>
      editMessage(tx, { messageId: id, senderId: a, body: "new", expectedRevision: 1 }),
    );
    expect(edited.status).toBe("ok");
    if (edited.status === "ok") expect(edited.message.revision).toBe(2);

    const deleted = await getDb().transaction((tx) =>
      deleteMessage(tx, { messageId: id, senderId: a }),
    );
    expect(deleted.status).toBe("ok");
    if (deleted.status === "ok") {
      expect(deleted.message.deletedAt).not.toBeNull();
      expect(deleted.message.body).toBe("");
      expect(deleted.message.mediaKey).toBeNull();
      expect(deleted.message.revision).toBe(3);
    }

    const again = await getDb().transaction((tx) =>
      deleteMessage(tx, { messageId: id, senderId: a }),
    );
    expect(again.status).toBe("unchanged");

    const jobs = await getDb()
      .select()
      .from(deletionJobs)
      .where(eq(deletionJobs.objectKey, mediaKey));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("pending");

    const types = (
      await getDb()
        .select({ type: messageEvents.type })
        .from(messageEvents)
        .where(eq(messageEvents.conversationId, matchId))
        .orderBy(messageEvents.sequence)
    ).map((row) => row.type);
    expect(types).toEqual(["message.created", "message.edited", "message.deleted"]);

    // B111 regression: delete-for-everyone must keep the message tombstone row
    // paired with its message.created event. Direct row deletion in test
    // cleanup leaves an active-account orphan created event.
    const [tombstone] = await getDb()
      .select({ id: messages.id, deletedAt: messages.deletedAt, body: messages.body })
      .from(messages)
      .where(eq(messages.id, id));
    expect(tombstone?.deletedAt).not.toBeNull();
    expect(tombstone?.body).toBe("");
    const createdEvents = await getDb()
      .select({ entityId: messageEvents.entityId })
      .from(messageEvents)
      .where(
        and(
          eq(messageEvents.conversationId, matchId),
          eq(messageEvents.type, "message.created"),
        ),
      );
    expect(createdEvents).toHaveLength(1);
    expect(createdEvents[0]?.entityId).toBe(id);

    const [inbox] = await getDb()
      .select()
      .from(conversationInbox)
      .where(
        and(eq(conversationInbox.matchId, matchId), eq(conversationInbox.userId, a)),
      );
    expect(inbox?.lastPreview).toBeNull();
    expect(inbox?.unreadCount).toBe(0);
  });

  it("resets disposable fixture conversations atomically without orphan events", async () => {
    const { a, matchId } = await makePair();
    await send(matchId, a, "fixture one");
    await send(matchId, a, "fixture two");

    const cleaned = await resetDisposableConversation(TEST_DB, matchId);
    expect(cleaned.messages).toBe(2);
    expect(cleaned.messageEvents).toBe(2);
    expect(cleaned.inboxRows).toBe(2);
    expect(cleaned.streamRows).toBe(1);
    expect(cleaned.matches).toBe(1);

    const remainingMessages = await getDb()
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.matchId, matchId));
    const remainingEvents = await getDb()
      .select({ id: messageEvents.eventId })
      .from(messageEvents)
      .where(eq(messageEvents.conversationId, matchId));
    expect(remainingMessages).toHaveLength(0);
    expect(remainingEvents).toHaveLength(0);
  });

  it("replays more than 200 events contiguously, pages, and resets on an expired cursor", async () => {
    const { a, matchId } = await makePair();
    for (let index = 0; index < 205; index += 1) {
      await send(matchId, a, `m${index}`);
    }

    const first = await syncConversation({ matchId, userId: a, after: 0, limit: 100 });
    expect(first && !first.reset).toBe(true);
    if (!first || first.reset) throw new Error("unexpected reset");
    expect(first.events).toHaveLength(100);
    expect(first.hasMore).toBe(true);
    expect(first.events[0]?.seq).toBe(1);
    expect(first.nextCursor).toBe(100);

    const second = await syncConversation({
      matchId,
      userId: a,
      after: first.nextCursor,
      limit: 100,
    });
    if (!second || second.reset) throw new Error("unexpected reset");
    expect(second.events[0]?.seq).toBe(101);
    expect(second.nextCursor).toBe(200);

    const third = await syncConversation({
      matchId,
      userId: a,
      after: second.nextCursor,
      limit: 100,
    });
    if (!third || third.reset) throw new Error("unexpected reset");
    expect(third.events.map((event) => event.seq)).toEqual([201, 202, 203, 204, 205]);
    expect(third.hasMore).toBe(false);

    // Every created event carries its message snapshot.
    const payload = third.events[0]?.payload as {
      message?: { body?: string; sequence?: number };
    };
    expect(payload.message?.body).toBe("m200");
    expect(payload.message?.sequence).toBe(201);

    const beyond = await syncConversation({ matchId, userId: a, after: 999, limit: 10 });
    expect(beyond?.reset).toBe(true);

    // Shrink replay window and ask from zero: reset required.
    await getDb()
      .update(conversationStreams)
      .set({ minReplaySequence: 50 })
      .where(eq(conversationStreams.conversationId, matchId));
    const expired = await syncConversation({ matchId, userId: a, after: 0, limit: 10 });
    expect(expired?.reset).toBe(true);

    // History paging is separate from event replay.
    const page = await historyPage({
      matchId,
      userId: a,
      beforeSequence: 100,
      limit: 10,
    });
    expect(page?.messages.map((message) => message.sequence)).toEqual([
      90, 91, 92, 93, 94, 95, 96, 97, 98, 99,
    ]);
    expect(page?.hasMore).toBe(true);

    // A non-member cannot sync or read history.
    const outsider = await makeUser("outsider");
    expect(await syncConversation({ matchId, userId: outsider, after: 0 })).toBeNull();
    expect(await historyPage({ matchId, userId: outsider })).toBeNull();
  }, 30_000);

  it("hides for me without leaking the hide to the other member", async () => {
    const { a, b, matchId } = await makePair();
    const sent = await send(matchId, a, "visible to all");
    if (sent.status !== "created") throw new Error("send failed");
    const id = sent.message.id;

    const hidden = await getDb().transaction((tx) =>
      hideMessage(tx, { messageId: id, userId: b }),
    );
    expect(hidden.status).toBe("ok");

    const forB = await historyPage({ matchId, userId: b });
    expect(forB?.messages).toHaveLength(0);
    const forA = await historyPage({ matchId, userId: a });
    expect(forA?.messages).toHaveLength(1);

    const eventsForA = await syncConversation({ matchId, userId: a, after: 0 });
    if (!eventsForA || eventsForA.reset) throw new Error("unexpected reset");
    const hiddenForA = eventsForA.events.find((event) => event.seq === 2);
    expect(hiddenForA?.type).toBe("noop");
    expect(hiddenForA?.payload).toEqual({});

    const eventsForB = await syncConversation({ matchId, userId: b, after: 0 });
    if (!eventsForB || eventsForB.reset) throw new Error("unexpected reset");
    const hiddenForB = eventsForB.events.find((event) => event.seq === 2);
    expect(hiddenForB?.type).toBe("message.hidden");
  });

  it("keeps delivered and seen receipts monotonic and clears unread", async () => {
    const { a, b, matchId } = await makePair();
    for (const body of ["one", "two", "three"]) await send(matchId, a, body);

    const delivered = await getDb().transaction((tx) =>
      updateReceipt(tx, { matchId, userId: b, kind: "delivered", sequence: 2 }),
    );
    expect(delivered.status).toBe("ok");
    if (delivered.status === "ok") {
      expect(delivered.advanced).toBe(true);
      expect(delivered.state.myDeliveredSequence).toBe(2);
      expect(delivered.state.partnerReadSequence).toBe(0);
    }

    const seen = await getDb().transaction((tx) =>
      updateReceipt(tx, { matchId, userId: b, kind: "read", sequence: 3 }),
    );
    if (seen.status !== "ok") throw new Error("receipt failed");
    expect(seen.state.myReadSequence).toBe(3);
    expect(seen.state.partnerReadSequence).toBe(0);

    // Replaying an older watermark is a no-op.
    const older = await getDb().transaction((tx) =>
      updateReceipt(tx, { matchId, userId: b, kind: "read", sequence: 1 }),
    );
    if (older.status !== "ok") throw new Error("receipt failed");
    expect(older.advanced).toBe(false);
    expect(older.state.myReadSequence).toBe(3);

    const [inboxB] = await getDb()
      .select()
      .from(conversationInbox)
      .where(
        and(eq(conversationInbox.matchId, matchId), eq(conversationInbox.userId, b)),
      );
    expect(inboxB?.unreadCount).toBe(0);

    // A reads: B sees A's watermark as partnerReadSequence.
    const fromA = await getDb().transaction((tx) =>
      updateReceipt(tx, { matchId, userId: a, kind: "read" }),
    );
    if (fromA.status !== "ok") throw new Error("receipt failed");
    const stateForB = await getDb().transaction((tx) =>
      updateReceipt(tx, { matchId, userId: b, kind: "delivered", sequence: 3 }),
    );
    if (stateForB.status !== "ok") throw new Error("receipt failed");
    expect(stateForB.state.partnerReadSequence).toBeGreaterThanOrEqual(1);

    const readEvents = await getDb()
      .select()
      .from(messageEvents)
      .where(
        and(
          eq(messageEvents.conversationId, matchId),
          eq(messageEvents.type, "receipt.read"),
        ),
      );
    expect(readEvents.length).toBeGreaterThanOrEqual(2);

    // Legacy read_at column is updated for the old poll UI.
    const readRows = await getDb()
      .select()
      .from(messages)
      .where(and(eq(messages.matchId, matchId), eq(messages.sender, a)));
    expect(readRows.every((row) => row.readAt !== null)).toBe(true);
  });

  it("rebuilds the inbox projection from canonical rows", async () => {
    const { a, b, matchId } = await makePair();
    await send(matchId, a, "hello");
    await send(matchId, b, "hi back");
    await send(matchId, a, "third");

    await getDb()
      .update(conversationInbox)
      .set({ unreadCount: 999, lastPreview: "corrupt" })
      .where(eq(conversationInbox.matchId, matchId));

    await getDb().transaction((tx) => rebuildInboxForMatch(tx, matchId));

    const [inboxB] = await getDb()
      .select()
      .from(conversationInbox)
      .where(
        and(eq(conversationInbox.matchId, matchId), eq(conversationInbox.userId, b)),
      );
    expect(inboxB?.unreadCount).toBe(2);
    expect(inboxB?.lastPreview).toBe("third");
    expect(inboxB?.lastFromMe).toBe(false);

    const [inboxA] = await getDb()
      .select()
      .from(conversationInbox)
      .where(
        and(eq(conversationInbox.matchId, matchId), eq(conversationInbox.userId, a)),
      );
    expect(inboxA?.unreadCount).toBe(1);
    expect(inboxA?.lastPreview).toBe("third");
    expect(inboxA?.lastFromMe).toBe(true);
  });

  it("enforces one active anonymous pairing per person at the database level", async () => {
    const a = await makeUser("anon-a");
    const b = await makeUser("anon-b");
    const c = await makeUser("anon-c");
    const [x, y] = a < b ? [a, b] : [b, a];
    const [p, q] = a < c ? [a, c] : [c, a];

    await getDb().insert(anonThreads).values({ userA: x, userB: y, status: "active" });
    await expect(
      getDb().insert(anonThreads).values({ userA: p, userB: q, status: "active" }),
    ).rejects.toThrow();

    // Ended threads do not block a new pairing.
    await getDb()
      .update(anonThreads)
      .set({ status: "ended", endedAt: new Date() })
      .where(eq(anonThreads.userA, x));
    await expect(
      getDb().insert(anonThreads).values({ userA: p, userB: q, status: "active" }),
    ).resolves.toBeDefined();
  });

  it("authorizes media by object class, membership and block state", async () => {
    const { a, b, matchId } = await makePair();
    const outsider = await makeUser("media-outsider");
    const photoKey = `photos/${a}/${crypto.randomUUID()}.jpg`;
    const privateKey = `photos/${a}/${crypto.randomUUID()}.jpg`;
    const chatKey = `chat/${a}/${crypto.randomUUID()}.jpg`;

    await getDb()
      .insert(photos)
      .values([
        { userId: a, r2Key: photoKey, ord: 0, reviewed: true },
        { userId: a, r2Key: privateKey, ord: 1, reviewed: false },
      ]);
    await getDb()
      .insert(attachmentIntents)
      .values({
        userId: a,
        objectKey: chatKey,
        kind: "image",
        expectedMime: "image/jpeg",
        expectedSize: 10,
        status: "complete",
        expiresAt: new Date(Date.now() + 60_000),
        completedAt: new Date(),
      });
    const sent = await getDb().transaction((tx) =>
      appendMessage(tx, {
        matchId,
        senderId: a,
        clientId: crypto.randomUUID(),
        body: "",
        kind: "image",
        mediaKey: chatKey,
        mediaMime: "image/jpeg",
      }),
    );
    if (sent.status !== "created") throw new Error("seed media failed");

    // Signed out / unknown classes are denied.
    expect(await canViewMedia(chatKey, null)).toBe(false);

    // Profile photo: reviewed visible to signed-in active users; unreviewed only owner.
    expect(await canViewMedia(photoKey, b)).toBe(true);
    expect(await canViewMedia(photoKey, outsider)).toBe(true);
    expect(await canViewMedia(privateKey, outsider)).toBe(false);
    expect(await canViewMedia(privateKey, a)).toBe(true);

    // Chat attachment: only match members while not deleted.
    expect(await canViewMedia(chatKey, b)).toBe(true);
    expect(await canViewMedia(chatKey, outsider)).toBe(false);
    expect(await canViewMedia(chatKey, a)).toBe(true);

    // After delete-for-everyone the key is denied for everyone.
    const deleted = await getDb().transaction((tx) =>
      deleteMessage(tx, { messageId: sent.message.id, senderId: a }),
    );
    expect(deleted.status).toBe("ok");
    expect(await canViewMedia(chatKey, b)).toBe(false);
    expect(await canViewMedia(chatKey, a)).toBe(false);

    // Blocked users lose access to each other's media.
    const otherPhoto = `photos/${b}/${crypto.randomUUID()}.jpg`;
    await getDb()
      .insert(photos)
      .values({ userId: b, r2Key: otherPhoto, ord: 0, reviewed: true });
    expect(await canViewMedia(otherPhoto, a)).toBe(true);
    await getDb().insert(blocks).values({ blocker: a, blocked: b });
    expect(await canViewMedia(otherPhoto, a)).toBe(false);
  });

  it("fail-closed media access handles event banners and profile banners", async () => {
    const owner = await makeUser("banner-owner");
    const viewer = await makeUser("banner-viewer");
    const bannerKey = `banners/${owner}/${crypto.randomUUID()}.jpg`;
    await getDb().insert(profiles).values({
      userId: owner,
      lookingFor: "see-where-it-goes",
      bannerKey,
    });
    expect(await canViewMedia(bannerKey, viewer)).toBe(true);
    expect(
      await canViewMedia(`banners/${owner}/${crypto.randomUUID()}.jpg`, viewer),
    ).toBe(false);
  });
});
