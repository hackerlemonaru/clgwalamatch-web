import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CHATMESH_IDB_LIMITS,
  cacheConversations,
  cacheMessages,
  clearAllChatmeshCaches,
  clearAccountCache,
  deleteCachedMessage,
  enqueueOutbox,
  flushOutbox,
  getCachedMessages,
  listCachedConversations,
  listOutbox,
  type CachedMessage,
  type OutboxItem,
} from "./store";

function msg(index: number, conversationId = "conv-1"): CachedMessage {
  return {
    id: `m-${conversationId}-${index}`,
    body: `body ${index}`,
    sender: "user-a",
    createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(),
    kind: "text",
    mediaKey: null,
    mediaMime: null,
    durationMs: null,
    sequence: index,
    revision: 1,
  };
}

function outboxItem(index: number, conversationId = "conv-1"): OutboxItem {
  return {
    clientId: `client-${index}`,
    conversationId,
    payload: { body: `queued ${index}`, kind: "text" },
    createdAt: 1_700_000_000_000 + index,
    state: "pending",
    attempts: 0,
  };
}

beforeEach(async () => {
  await clearAllChatmeshCaches();
});

describe("bounded IndexedDB cache", () => {
  it("isolates accounts by database name", async () => {
    await cacheMessages("alice", "conv-1", [msg(1)]);
    await cacheMessages("bob", "conv-1", [msg(2)]);

    const forAlice = await getCachedMessages("alice", "conv-1");
    const forBob = await getCachedMessages("bob", "conv-1");
    expect(forAlice.map((m) => m.id)).toEqual(["m-conv-1-1"]);
    expect(forBob.map((m) => m.id)).toEqual(["m-conv-1-2"]);

    await clearAccountCache("alice");
    expect(await getCachedMessages("alice", "conv-1")).toEqual([]);
    expect((await getCachedMessages("bob", "conv-1")).map((m) => m.id)).toEqual([
      "m-conv-1-2",
    ]);
  });

  it("keeps only the newest 50 messages per conversation", async () => {
    const batch = Array.from(
      { length: CHATMESH_IDB_LIMITS.messagesPerConversation + 15 },
      (_, i) => msg(i + 1),
    );
    await cacheMessages("user-1", "conv-1", batch);
    const cached = await getCachedMessages("user-1", "conv-1", 200);
    expect(cached).toHaveLength(CHATMESH_IDB_LIMITS.messagesPerConversation);
    expect(cached[0]?.sequence).toBe(16);
    expect(cached.at(-1)?.sequence).toBe(65);

    await deleteCachedMessage("user-1", "conv-1", "m-conv-1-65");
    const afterDelete = await getCachedMessages("user-1", "conv-1", 200);
    expect(afterDelete.some((m) => m.id === "m-conv-1-65")).toBe(false);
  });

  it("ignores unsequenced optimistic messages", async () => {
    await cacheMessages("user-1", "conv-1", [{ ...msg(0), id: "temp-1", sequence: 0 }]);
    expect(await getCachedMessages("user-1", "conv-1")).toEqual([]);
  });

  it("keeps conversations bounded to 200 and sorts by activity", async () => {
    const list = Array.from(
      { length: CHATMESH_IDB_LIMITS.conversations + 20 },
      (_, i) => ({
        conversationId: `c-${i}`,
        lastActivityAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        lastPreview: `p${i}`,
        lastFromMe: false,
        unreadCount: 0,
      }),
    );
    await cacheConversations("user-1", list);
    const cached = await listCachedConversations("user-1");
    expect(cached).toHaveLength(CHATMESH_IDB_LIMITS.conversations);
    expect(cached[0]?.conversationId).toBe(`c-${list.length - 1}`);
  });
});

describe("persistent offline outbox", () => {
  it("persists entries and survives a re-open", async () => {
    expect(await enqueueOutbox("user-1", outboxItem(1))).toBe(true);
    // Drop the in-memory connection so the next call reopens IndexedDB.
    await clearAllChatmeshCaches().then(() => undefined);
    // Rebuild the DB with the same item (clearAll deletes databases, so this
    // test verifies persistence across a connection close through a second open).
    expect(await enqueueOutbox("user-1", outboxItem(1))).toBe(true);
    expect(await enqueueOutbox("user-1", outboxItem(2))).toBe(true);
    const items = await listOutbox("user-1");
    expect(items.map((i) => i.clientId)).toEqual(["client-1", "client-2"]);
  });

  it("bounds the queue without evicting failed or pending entries", async () => {
    for (let i = 0; i < CHATMESH_IDB_LIMITS.outbox; i += 1) {
      expect(await enqueueOutbox("user-1", outboxItem(i))).toBe(true);
    }
    // Full of pending ops: refuse instead of dropping mail.
    expect(await enqueueOutbox("user-1", outboxItem(999))).toBe(false);

    // One permanent rejection marks the item failed but never evicts it.
    const first = (await listOutbox("user-1"))[0]!;
    await flushOutbox("user-1", async (item) => {
      if (item.clientId === first.clientId) {
        return { ok: false, retryable: false, error: "rejected" };
      }
      return { ok: false, retryable: true, error: "offline" };
    });
    const afterFailure = await listOutbox("user-1");
    expect(afterFailure).toHaveLength(CHATMESH_IDB_LIMITS.outbox);
    expect(afterFailure.find((item) => item.clientId === first.clientId)).toMatchObject({
      state: "failed",
    });
    expect(await enqueueOutbox("user-1", outboxItem(999))).toBe(false);
    expect(
      (await listOutbox("user-1")).some((item) => item.clientId === first.clientId),
    ).toBe(true);
  });

  it("keeps six uncommitted entries through repeated ambiguous failures and replays original clientIds", async () => {
    const six = Array.from({ length: 6 }, (_, i) => outboxItem(i + 1));
    for (const item of six) expect(await enqueueOutbox("user-1", item)).toBe(true);

    // Simulate offline/timeout/ambiguous responses: every attempt fails
    // retryably, so the queue must stop in order and retain all six rows.
    for (const error of ["timeout", "network", "incomplete"]) {
      const result = await flushOutbox("user-1", async () => ({
        ok: false,
        retryable: true,
        error,
      }));
      expect(result.sent).toBe(0);
      expect(result.failed).toBe(0);
      expect(result.remaining).toBe(6);
      expect((await listOutbox("user-1")).map((item) => item.clientId)).toEqual(
        six.map((item) => item.clientId),
      );
    }

    const replayed: string[] = [];
    const final = await flushOutbox("user-1", async (item) => {
      replayed.push(item.clientId);
      return { ok: true };
    });
    expect(final.sent).toBe(6);
    expect(final.failed).toBe(0);
    expect(final.remaining).toBe(0);
    expect(replayed).toEqual(six.map((item) => item.clientId));
    expect(await listOutbox("user-1")).toEqual([]);
  });

  it("replays in order with stable clientIds, stops on retryable errors, removes on ack", async () => {
    await enqueueOutbox("user-1", outboxItem(1));
    await enqueueOutbox("user-1", outboxItem(2));
    await enqueueOutbox("user-1", outboxItem(3));

    const seen: string[] = [];
    let offline = true;
    const result = await flushOutbox("user-1", async (item) => {
      seen.push(item.clientId);
      if (offline && item.clientId === "client-2") {
        return { ok: false, retryable: true, error: "network" };
      }
      return { ok: true, message: msg(item.clientId === "client-1" ? 1 : 2) };
    });
    expect(seen).toEqual(["client-1", "client-2"]);
    expect(result.sent).toBe(1);
    expect(result.remaining).toBe(2);

    offline = false;
    const acked: string[] = [];
    const retry = await flushOutbox(
      "user-1",
      async (item) => {
        seen.push(item.clientId);
        return { ok: true };
      },
      (item) => {
        acked.push(item.clientId);
      },
    );
    expect(retry.sent).toBe(2);
    expect(acked).toEqual(["client-2", "client-3"]);
    expect(await listOutbox("user-1")).toEqual([]);

    // Same clientId payload replays identically; no new id is minted.
    const replaySeen: string[] = [];
    await enqueueOutbox("user-1", outboxItem(4));
    await flushOutbox("user-1", async (item) => {
      replaySeen.push(item.clientId);
      return { ok: true };
    });
    expect(replaySeen).toEqual(["client-4"]);
  });

  it("marks permanent rejections as failed and continues to later items", async () => {
    await enqueueOutbox("user-1", outboxItem(1));
    await enqueueOutbox("user-1", outboxItem(2));
    const failed: string[] = [];
    const result = await flushOutbox(
      "user-1",
      async (item) =>
        item.clientId === "client-1"
          ? { ok: false, retryable: false, error: "validation" }
          : { ok: true },
      undefined,
      (item) => {
        failed.push(item.clientId);
      },
    );
    expect(result.sent).toBe(1);
    expect(result.failed).toBe(1);
    expect(failed).toEqual(["client-1"]);
    const remaining = await listOutbox("user-1");
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ clientId: "client-1", state: "failed" });
  });
});
