/**
 * Bounded IndexedDB cache and persistent offline outbox for chat.
 *
 * - One database per account: `chatmesh:<userId>` (account isolation; logout
 *   clears every `chatmesh:*` database).
 * - Bounds: latest 50 messages per conversation, 200 conversations, 50 queued
 *   outbox operations.
 * - Outbox entries keep their stable `clientId`, so replaying after reload is
 *   deduplicated by the server's idempotency constraint and can never create
 *   a duplicate message.
 */

export const CHATMESH_IDB_LIMITS = {
  messagesPerConversation: 50,
  conversations: 200,
  outbox: 50,
} as const;

export type CachedMessage = {
  id: string;
  clientId?: string;
  body: string;
  sender: string;
  createdAt: string;
  kind: string;
  mediaKey: string | null;
  mediaMime: string | null;
  durationMs: number | null;
  editedAt?: string | null;
  deletedAt?: string | null;
  sequence: number;
  revision: number;
};

export type CachedConversation = {
  conversationId: string;
  lastActivityAt: string;
  lastPreview: string | null;
  lastFromMe: boolean;
  unreadCount: number;
  lastMessageAt?: string | null;
};

export type OutboxPayload = {
  body: string;
  kind: "text" | "image" | "audio";
  mediaKey?: string;
  mediaMime?: string;
  durationMs?: number;
};

export type OutboxItem = {
  clientId: string;
  conversationId: string;
  payload: OutboxPayload;
  createdAt: number;
  state: "pending" | "failed";
  attempts: number;
  error?: string;
};

type MessageRecord = CachedMessage & { conversationId: string };

const DB_VERSION = 1;
const STORE_MESSAGES = "messages";
const STORE_CONVERSATIONS = "conversations";
const STORE_OUTBOX = "outbox";

const openCache = new Map<string, Promise<IDBDatabase>>();

export function accountDbName(userId: string): string {
  return `chatmesh:${userId}`;
}

export function idbAvailable(): boolean {
  return typeof indexedDB !== "undefined";
}

export function openChatDb(userId: string): Promise<IDBDatabase> {
  if (!idbAvailable()) return Promise.reject(new Error("indexeddb_unavailable"));
  const existing = openCache.get(userId);
  if (existing) return existing;

  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(accountDbName(userId), DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
        const store = db.createObjectStore(STORE_MESSAGES, {
          keyPath: ["conversationId", "id"],
        });
        store.createIndex("by_conversation", "conversationId", { unique: false });
        store.createIndex("by_conversation_sequence", ["conversationId", "sequence"], {
          unique: false,
        });
      }
      if (!db.objectStoreNames.contains(STORE_CONVERSATIONS)) {
        const store = db.createObjectStore(STORE_CONVERSATIONS, {
          keyPath: "conversationId",
        });
        store.createIndex("by_activity", "lastActivityAt", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
        const store = db.createObjectStore(STORE_OUTBOX, { keyPath: "clientId" });
        store.createIndex("by_created", "createdAt", { unique: false });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("idb_open_failed"));
    request.onblocked = () => reject(new Error("idb_blocked"));
  }).catch((error) => {
    openCache.delete(userId);
    throw error;
  });

  openCache.set(userId, opening);
  return opening;
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("idb_request_failed"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("idb_tx_failed"));
    tx.onabort = () => reject(tx.error ?? new Error("idb_tx_aborted"));
  });
}

/** Stores canonical messages and prunes the conversation to the newest 50. */
export async function cacheMessages(
  userId: string,
  conversationId: string,
  messages: CachedMessage[],
): Promise<void> {
  const canonical = messages.filter((message) => message.sequence > 0);
  if (canonical.length === 0) return;
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_MESSAGES, "readwrite");
  const store = tx.objectStore(STORE_MESSAGES);
  for (const message of canonical) {
    const record: MessageRecord = { ...message, conversationId };
    store.put(record);
  }
  const allRequest = store.index("by_conversation").getAll(conversationId);
  allRequest.onsuccess = () => {
    const rows = (allRequest.result as MessageRecord[]).sort(
      (a, b) => b.sequence - a.sequence,
    );
    for (const stale of rows.slice(CHATMESH_IDB_LIMITS.messagesPerConversation)) {
      store.delete([conversationId, stale.id]);
    }
  };
  await txDone(tx);
}

export async function getCachedMessages(
  userId: string,
  conversationId: string,
  limit: number = CHATMESH_IDB_LIMITS.messagesPerConversation,
): Promise<CachedMessage[]> {
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_MESSAGES, "readonly");
  const request = tx
    .objectStore(STORE_MESSAGES)
    .index("by_conversation")
    .getAll(conversationId);
  const rows = (await promisify(request)) as MessageRecord[];
  await txDone(tx);
  return rows
    .sort((a, b) => a.sequence - b.sequence)
    .slice(-Math.max(1, limit))
    .map(({ conversationId: _conversationId, ...message }) => message);
}

/** Applies an edit/delete tombstone patch to one cached message if present. */
export async function patchCachedMessage(
  userId: string,
  conversationId: string,
  messageId: string,
  patch: Partial<CachedMessage>,
): Promise<void> {
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_MESSAGES, "readwrite");
  const store = tx.objectStore(STORE_MESSAGES);
  const request = store.get([conversationId, messageId]);
  request.onsuccess = () => {
    const existing = request.result as MessageRecord | undefined;
    if (existing) store.put({ ...existing, ...patch, id: messageId, conversationId });
  };
  await txDone(tx);
}

/** Replaces a conversation's cached window (used after a sync reset). */
export async function replaceConversationMessages(
  userId: string,
  conversationId: string,
  messages: CachedMessage[],
): Promise<void> {
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_MESSAGES, "readwrite");
  const store = tx.objectStore(STORE_MESSAGES);
  const range = IDBKeyRange.bound([conversationId, ""], [conversationId, "\uffff"]);
  store.delete(range);
  for (const message of messages) {
    if (message.sequence > 0) store.put({ ...message, conversationId });
  }
  await txDone(tx);
}

export async function deleteCachedMessage(
  userId: string,
  conversationId: string,
  messageId: string,
): Promise<void> {
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_MESSAGES, "readwrite");
  tx.objectStore(STORE_MESSAGES).delete([conversationId, messageId]);
  await txDone(tx);
}

/** Bounded conversation index, newest activity first. */
export async function cacheConversations(
  userId: string,
  conversations: CachedConversation[],
): Promise<void> {
  if (conversations.length === 0) return;
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_CONVERSATIONS, "readwrite");
  const store = tx.objectStore(STORE_CONVERSATIONS);
  for (const conversation of conversations) store.put(conversation);
  const allRequest = store.index("by_activity").getAll();
  allRequest.onsuccess = () => {
    const rows = allRequest.result as CachedConversation[];
    rows.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    for (const stale of rows.slice(CHATMESH_IDB_LIMITS.conversations)) {
      store.delete(stale.conversationId);
    }
  };
  await txDone(tx);
}

export async function listCachedConversations(
  userId: string,
): Promise<CachedConversation[]> {
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_CONVERSATIONS, "readonly");
  const rows = (await promisify(tx.objectStore(STORE_CONVERSATIONS).getAll())) as
    CachedConversation[] | undefined;
  await txDone(tx);
  return (rows ?? []).sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
}

/**
 * Adds one operation to the durable outbox. Evicts failed entries first; when
 * the bound is full of pending operations it refuses instead of losing mail.
 */
export async function enqueueOutbox(userId: string, item: OutboxItem): Promise<boolean> {
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_OUTBOX, "readwrite");
  const store = tx.objectStore(STORE_OUTBOX);
  const existing = (await promisify(store.getAll())) as OutboxItem[];
  if (existing.length >= CHATMESH_IDB_LIMITS.outbox) {
    const failed = existing
      .filter((entry) => entry.state === "failed")
      .sort((a, b) => a.createdAt - b.createdAt);
    let total = existing.length;
    for (const entry of failed) {
      if (total < CHATMESH_IDB_LIMITS.outbox) break;
      store.delete(entry.clientId);
      total -= 1;
    }
    if (total >= CHATMESH_IDB_LIMITS.outbox) {
      await txDone(tx);
      return false;
    }
  }
  store.put(item);
  await txDone(tx);
  return true;
}

export async function listOutbox(userId: string): Promise<OutboxItem[]> {
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_OUTBOX, "readonly");
  const rows = (await promisify(tx.objectStore(STORE_OUTBOX).getAll())) as OutboxItem[];
  await txDone(tx);
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export async function updateOutbox(userId: string, item: OutboxItem): Promise<void> {
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_OUTBOX, "readwrite");
  tx.objectStore(STORE_OUTBOX).put(item);
  await txDone(tx);
}

export async function removeOutbox(userId: string, clientId: string): Promise<void> {
  const db = await openChatDb(userId);
  const tx = db.transaction(STORE_OUTBOX, "readwrite");
  tx.objectStore(STORE_OUTBOX).delete(clientId);
  await txDone(tx);
}

export async function clearAccountCache(userId: string): Promise<void> {
  const pending = openCache.get(userId);
  openCache.delete(userId);
  if (pending) {
    try {
      const db = await pending;
      db.close();
    } catch {
      // never opened
    }
  }
  if (!idbAvailable()) return;
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(accountDbName(userId));
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

/** Clears every account's chat cache (used on sign-out). */
export async function clearAllChatmeshCaches(): Promise<void> {
  if (!idbAvailable()) return;
  const names = new Set<string>();
  for (const userId of [...openCache.keys()]) names.add(accountDbName(userId));
  try {
    const dbs = await indexedDB.databases?.();
    for (const db of dbs ?? []) {
      if (db.name?.startsWith("chatmesh:")) names.add(db.name);
    }
  } catch {
    // databases() unsupported: clear known open ones only
  }
  await Promise.all(
    [...names].map(
      (name) =>
        new Promise<void>((resolve) => {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = () => resolve();
          request.onerror = () => resolve();
          request.onblocked = () => resolve();
        }),
    ),
  );
  openCache.clear();
}

export type OutboxSendResult =
  | { ok: true; message?: CachedMessage }
  | { ok: false; retryable: boolean; error: string };

/**
 * Replays pending outbox items in creation order. Network/5xx failures stop
 * the loop (order is preserved and the item stays pending); permanent
 * rejections mark the item failed so it is visible and not retried forever.
 */
export async function flushOutbox(
  userId: string,
  send: (item: OutboxItem) => Promise<OutboxSendResult>,
  onAck?: (item: OutboxItem, message?: CachedMessage) => void | Promise<void>,
  onFail?: (item: OutboxItem) => void | Promise<void>,
): Promise<{ sent: number; failed: number; remaining: number }> {
  const items = (await listOutbox(userId)).filter((item) => item.state === "pending");
  let sent = 0;
  let failed = 0;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const result = await send(item);
    if (result.ok) {
      await removeOutbox(userId, item.clientId);
      sent += 1;
      await onAck?.(item, result.message);
      continue;
    }
    const updated: OutboxItem = {
      ...item,
      attempts: item.attempts + 1,
      error: result.error,
      state: result.retryable ? "pending" : "failed",
    };
    await updateOutbox(userId, updated);
    if (result.retryable) {
      return { sent, failed, remaining: items.length - index };
    }
    failed += 1;
    await onFail?.(updated);
  }
  const remaining = (await listOutbox(userId)).filter(
    (item) => item.state === "pending",
  ).length;
  return { sent, failed, remaining };
}
