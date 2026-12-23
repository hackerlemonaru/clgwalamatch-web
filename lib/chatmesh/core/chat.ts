import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { getDb } from "@/lib/db";
import {
  attachmentIntents,
  conversationInbox,
  conversationStreams,
  deletionJobs,
  matches,
  messageEvents,
  messageHides,
  messages,
  outboxEvents,
} from "@/lib/db/schema";
import type {
  CanonicalMessage,
  EventEnvelope,
  ReceiptState,
  SyncPage,
} from "@/lib/chatmesh/contracts";
import { effectiveWriterContext } from "@/lib/chatmesh/dbmesh/context";

export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

type MessageKind = "text" | "image" | "audio";

const MAX_SYNC_PAGE = 200;
const MAX_HISTORY_PAGE = 100;

/** Deterministic ordered pair as stored in `matches`. */
export function orderedTuple(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function iso(date: Date | null | undefined): string | null {
  return date ? new Date(date).toISOString() : null;
}

function toCanonical(row: typeof messages.$inferSelect): CanonicalMessage {
  return {
    id: row.id,
    matchId: row.matchId,
    sender: row.sender,
    clientId: row.clientId ?? row.id,
    sequence: Number(row.sequence ?? 0),
    revision: row.revision,
    body: row.body,
    kind: row.kind,
    mediaKey: row.mediaKey,
    mediaMime: row.mediaMime,
    durationMs: row.durationMs,
    createdAt: row.createdAt.toISOString(),
    editedAt: iso(row.editedAt),
    deletedAt: iso(row.deletedAt),
  };
}

export type LockedMatch = {
  id: string;
  userA: string;
  userB: string;
  otherId: string;
};

/**
 * Locks the conversation row, verifies active membership and checks blocks.
 * Every chat mutation runs this first, so block/unmatch (which locks the same
 * match row) is serialized with sends, edits and deletes.
 */
async function lockMembership(
  tx: Tx,
  matchId: string,
  userId: string,
  options: { allowBlocked?: boolean } = {},
): Promise<
  { ok: true; match: LockedMatch } | { ok: false; code: "NOT_FOUND" | "SAFETY_BLOCKED" }
> {
  // Single round trip: lock the match row and evaluate the block pair in the
  // same statement. Block/unmatch lock the same match row, so the lock
  // serializes block delivery with this check (no separate block lookup).
  const [match] = await tx
    .select({
      id: matches.id,
      userA: matches.userA,
      userB: matches.userB,
      blocked: options.allowBlocked
        ? sql<boolean>`false`
        : sql<boolean>`exists (select 1 from blocks b where (b.blocker = ${userId} and b.blocked = (case when ${matches.userA} = ${userId} then ${matches.userB} else ${matches.userA} end)) or (b.blocker = (case when ${matches.userA} = ${userId} then ${matches.userB} else ${matches.userA} end) and b.blocked = ${userId}))`,
    })
    .from(matches)
    .where(eq(matches.id, matchId))
    .for("update")
    .limit(1);

  if (!match) return { ok: false, code: "NOT_FOUND" };
  if (match.userA !== userId && match.userB !== userId) {
    return { ok: false, code: "NOT_FOUND" };
  }
  await assertWriterAuthority(tx);
  const otherId = match.userA === userId ? match.userB : match.userA;
  if (match.blocked && !options.allowBlocked) {
    return { ok: false, code: "SAFETY_BLOCKED" };
  }

  return {
    ok: true,
    match: { id: match.id, userA: match.userA, userB: match.userB, otherId },
  };
}

/** Locks the conversation stream row and allocates the next contiguous sequence. */
async function nextSequence(tx: Tx, conversationId: string): Promise<number> {
  // Set-based one-statement sequence allocation: insert starts at 1, conflict
  // increments atomically, removing the old insert + update triple round trip.
  const [row] = await tx
    .insert(conversationStreams)
    .values({ conversationId, lastSequence: 1 })
    .onConflictDoUpdate({
      target: conversationStreams.conversationId,
      set: {
        lastSequence: sql`${conversationStreams.lastSequence} + 1`,
        updatedAt: new Date(),
      },
    })
    .returning({ sequence: conversationStreams.lastSequence });

  if (!row) throw new Error("conversation_stream_missing");
  return Number(row.sequence);
}

async function appendEvent(
  tx: Tx,
  input: {
    conversationId: string;
    sequence: number;
    type: string;
    entityId?: string | null;
    actorId?: string | null;
    revision?: number;
    payload: Record<string, unknown>;
    createdAt?: Date;
  },
): Promise<{ eventId: string; createdAt: Date }> {
  const [event] = await tx
    .insert(messageEvents)
    .values({
      conversationId: input.conversationId,
      sequence: input.sequence,
      type: input.type,
      entityId: input.entityId ?? null,
      actorId: input.actorId ?? null,
      revision: input.revision ?? 1,
      payload: input.payload,
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    })
    .returning({ eventId: messageEvents.eventId, createdAt: messageEvents.createdAt });
  if (!event) throw new Error("event_insert_failed");
  return event;
}

/**
 * Coalesces content-free sync hints: while an unleased pending row for the
 * same conversation exists, a newer hint updates it in place instead of adding
 * another provider fan-out. Hints are idempotent "sync now" triggers.
 */
async function enqueueOutbox(
  tx: Tx,
  input: { conversationId: string; topic: string; payload: Record<string, unknown> },
): Promise<void> {
  // Event coalescing per recipient on the single personal user channel: while
  // an unleased pending sync hint for the same recipient exists, a newer hint
  // updates it in place instead of creating another publication.
  const recipientId =
    typeof input.payload.recipientId === "string" ? input.payload.recipientId : null;
  const dedupeKey = recipientId
    ? `user:${recipientId}:sync`
    : `${input.conversationId}:sync`;
  const now = new Date();
  const payloadJson = JSON.stringify(input.payload);
  // One round trip: at most ONE unleased pending sync hint per recipient,
  // even while an older hint is in retry/offline backoff. The partial unique
  // index makes concurrent sends safe; the latest watermark replaces the
  // payload and coalesced_count records skipped hints. Notification hints are
  // disposable: canonical messages/events/inbox rows remain durable.
  await tx.execute(sql`
    insert into outbox_events (conversation_id, topic, payload, dedupe_key, status, available_at)
    values (${input.conversationId}::uuid, ${input.topic}, ${payloadJson}::jsonb, ${dedupeKey}, 'pending', ${now.toISOString()}::timestamptz)
    on conflict (dedupe_key) where status = 'pending' and dedupe_key is not null
    do update set
      -- Keep the pending hint pinned to the conversation/partition that created
      -- it. The latest conversation/watermark is carried in payload; moving the
      -- row across partitions would make partition transfer collide on the id.
      topic = excluded.topic,
      payload = excluded.payload,
      available_at = case
        when outbox_events.available_at <= ${now.toISOString()}::timestamptz then ${now.toISOString()}::timestamptz
        else excluded.available_at
      end,
      coalesced_count = outbox_events.coalesced_count + 1
  `);
}

/**
 * Fencing guard inside mutating transactions: a stale writer epoch is rejected.
 * The SQL function takes a FOR SHARE lock on the fence row, so an ownership
 * transfer (epoch bump) serializes with in-flight transactions: either the
 * transaction committed before the transfer, or it started after the transfer
 * and fails this assertion. A pre-transfer transaction cannot commit
 * conflicting rows after ownership moves (B56).
 */
async function assertWriterAuthority(tx: Tx): Promise<void> {
  const context = effectiveWriterContext();
  // Set the transaction-local routing context for the change-capture trigger
  // and assert the fence (and bounded authority lease when the app router is
  // active) in the same round trip.
  if (context.fencingToken && context.authorityValidUntil) {
    await tx.execute(
      sql`select set_config('chatmesh.partition_key', ${context.partitionKey}, true),
                 set_config('chatmesh.writer_epoch', ${String(context.epoch)}, true),
                 set_config('chatmesh.writer_fencing_token', ${context.fencingToken}, true),
                 set_config('chatmesh.authority_valid_until_ms', ${String(context.authorityValidUntil)}, true),
                 chatmesh_assert_writer_authority(${context.partitionKey}, ${context.epoch}::bigint, ${context.fencingToken}, to_timestamp(${context.authorityValidUntil} / 1000.0))`,
    );
    return;
  }
  await tx.execute(
    sql`select set_config('chatmesh.partition_key', ${context.partitionKey}, true),
               set_config('chatmesh.writer_epoch', ${String(context.epoch)}, true),
               chatmesh_assert_writer_epoch(${context.partitionKey}, ${context.epoch}::bigint)`,
  );
}

/**
 * Durable object-deletion manifest entry. Called in the same transaction as
 * the row change that orphaned the object. Never throws on duplicate keys.
 */
export async function enqueueObjectDeletion(
  tx: Tx,
  input: {
    objectKey: string;
    reason: string;
    userId?: string | null;
    subjectType?: string;
    subjectId?: string | null;
  },
): Promise<void> {
  if (!input.objectKey) return;
  await tx
    .insert(deletionJobs)
    .values({
      subjectType: input.subjectType ?? "object",
      subjectId: input.subjectId ?? input.userId ?? null,
      objectKey: input.objectKey,
      reason: input.reason,
    })
    .onConflictDoNothing();
}

/**
 * Creates the stream + inbox projection rows for a new match. Safe to call
 * repeatedly (idempotent). Every conversation must have these before traffic.
 */
export async function ensureConversation(
  tx: Tx,
  input: { matchId: string; userA: string; userB: string },
): Promise<void> {
  await tx
    .insert(conversationStreams)
    .values({ conversationId: input.matchId })
    .onConflictDoNothing({ target: conversationStreams.conversationId });

  const values = [
    { matchId: input.matchId, userId: input.userA, lastActivityAt: new Date() },
    { matchId: input.matchId, userId: input.userB, lastActivityAt: new Date() },
  ];
  await tx.insert(conversationInbox).values(values).onConflictDoNothing();
}

type MessagePayloadFields = {
  body: string;
  kind: MessageKind;
  mediaKey?: string | null;
  mediaMime?: string | null;
  durationMs?: number | null;
};

function samePayload(
  existing: typeof messages.$inferSelect,
  input: MessagePayloadFields,
): boolean {
  return (
    existing.body === input.body &&
    existing.kind === input.kind &&
    (existing.mediaKey ?? null) === (input.mediaKey ?? null) &&
    (existing.mediaMime ?? null) === (input.mediaMime ?? null) &&
    (existing.durationMs ?? null) === (input.durationMs ?? null)
  );
}

function previewFor(message: {
  body: string;
  kind: string;
  deletedAt?: Date | null;
}): string | null {
  if (message.deletedAt) return null;
  if (message.body) return message.body.slice(0, 200);
  return message.kind === "image"
    ? "Photo"
    : message.kind === "audio"
      ? "Voice note"
      : null;
}

async function upsertInboxOnCreatePair(
  tx: Tx,
  input: {
    matchId: string;
    senderId: string;
    recipientId: string;
    messageId: string;
    createdAt: Date;
    preview: string | null;
  },
): Promise<void> {
  // Set-based projection update for both members in one statement. The
  // recipient's unread count increments from EXCLUDED (1) while the sender's
  // adds zero; last preview fields update for both rows.
  const base = {
    matchId: input.matchId,
    lastActivityAt: input.createdAt,
    lastMessageAt: input.createdAt,
    lastMessageId: input.messageId,
    lastPreview: input.preview,
    revision: 1,
  };
  await tx
    .insert(conversationInbox)
    .values([
      { ...base, userId: input.senderId, lastFromMe: true, unreadCount: 0 },
      { ...base, userId: input.recipientId, lastFromMe: false, unreadCount: 1 },
    ])
    .onConflictDoUpdate({
      target: [conversationInbox.matchId, conversationInbox.userId],
      set: {
        lastActivityAt: sql`excluded.last_activity_at`,
        lastMessageAt: sql`excluded.last_message_at`,
        lastMessageId: sql`excluded.last_message_id`,
        lastPreview: sql`excluded.last_preview`,
        lastFromMe: sql`excluded.last_from_me`,
        unreadCount: sql`${conversationInbox.unreadCount} + excluded.unread_count`,
        revision: sql`${conversationInbox.revision} + 1`,
        updatedAt: new Date(),
      },
    });
}

export type AppendMessageResult =
  | { status: "created"; message: CanonicalMessage; recipientId: string }
  | { status: "duplicate"; message: CanonicalMessage; recipientId: string }
  | { status: "conflict" }
  | { status: "invalid_attachment" }
  | { status: "not_found" }
  | { status: "safety_blocked" };

/**
 * Atomic durable append: message row + ordered event + inbox projection +
 * outbox row in one transaction. A duplicate client id returns the exact
 * original row; a changed payload is a conflict, never a new message.
 */
export async function appendMessage(
  tx: Tx,
  input: {
    matchId: string;
    senderId: string;
    clientId: string;
    messageId?: string;
    body: string;
    kind: MessageKind;
    mediaKey?: string | null;
    mediaMime?: string | null;
    durationMs?: number | null;
  },
): Promise<AppendMessageResult> {
  const locked = await lockMembership(tx, input.matchId, input.senderId);
  if (!locked.ok) {
    return { status: locked.code === "SAFETY_BLOCKED" ? "safety_blocked" : "not_found" };
  }
  const { match } = locked;

  const fields: MessagePayloadFields = {
    body: input.body,
    kind: input.kind,
    mediaKey: input.mediaKey ?? null,
    mediaMime: input.mediaMime ?? null,
    durationMs: input.durationMs ?? null,
  };

  const [existing] = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.matchId, match.id),
        eq(messages.sender, input.senderId),
        eq(messages.clientId, input.clientId),
      ),
    )
    .limit(1);

  if (existing) {
    if (!samePayload(existing, fields)) return { status: "conflict" };
    return {
      status: "duplicate",
      message: toCanonical(existing),
      recipientId: match.otherId,
    };
  }

  const messageId = input.messageId ?? crypto.randomUUID();

  if (fields.mediaKey) {
    const [intent] = await tx
      .update(attachmentIntents)
      .set({ messageId })
      .where(
        and(
          eq(attachmentIntents.objectKey, fields.mediaKey),
          eq(attachmentIntents.userId, input.senderId),
          eq(attachmentIntents.kind, fields.kind),
          eq(attachmentIntents.status, "complete"),
          isNull(attachmentIntents.messageId),
        ),
      )
      .returning({ id: attachmentIntents.id });
    if (!intent) return { status: "invalid_attachment" };
  }

  const sequence = await nextSequence(tx, match.id);
  const now = new Date();

  const [created] = await tx
    .insert(messages)
    .values({
      id: messageId,
      matchId: match.id,
      sender: input.senderId,
      clientId: input.clientId.slice(0, 128),
      sequence,
      revision: 1,
      body: fields.body,
      kind: fields.kind,
      mediaKey: fields.mediaKey ?? null,
      mediaMime: fields.mediaMime ?? null,
      durationMs: fields.durationMs ?? null,
      createdAt: now,
    })
    .returning();

  if (!created) throw new Error("message_insert_failed");

  const canonical = toCanonical(created);
  const preview = previewFor(created);

  const event = await appendEvent(tx, {
    conversationId: match.id,
    sequence,
    type: "message.created",
    entityId: created.id,
    actorId: input.senderId,
    revision: 1,
    payload: {
      message: {
        id: canonical.id,
        senderId: canonical.sender,
        clientId: canonical.clientId,
        sequence: canonical.sequence,
        revision: canonical.revision,
        body: canonical.body,
        kind: canonical.kind,
        mediaKey: canonical.mediaKey,
        mediaMime: canonical.mediaMime,
        durationMs: canonical.durationMs,
        createdAt: canonical.createdAt,
      },
    },
    createdAt: now,
  });

  await upsertInboxOnCreatePair(tx, {
    matchId: match.id,
    senderId: input.senderId,
    recipientId: match.otherId,
    messageId: created.id,
    createdAt: now,
    preview,
  });

  await enqueueOutbox(tx, {
    conversationId: match.id,
    topic: "message.created",
    payload: {
      eventId: event.eventId,
      conversationId: match.id,
      sequence,
      messageId: created.id,
      recipientId: match.otherId,
    },
  });

  return { status: "created", message: canonical, recipientId: match.otherId };
}

export type MutateMessageResult =
  | { status: "ok"; message: CanonicalMessage; sequence: number }
  | { status: "unchanged"; message: CanonicalMessage }
  | { status: "conflict" }
  | { status: "not_found" }
  | { status: "safety_blocked" };

function rowsAffected(result: unknown): number {
  const record = result as { count?: number; rowCount?: number } | null;
  return Number(record?.count ?? record?.rowCount ?? 0);
}

/** Edit by the sender with optimistic revision check; appends an edit event. */
export async function editMessage(
  tx: Tx,
  input: {
    messageId: string;
    senderId: string;
    body: string;
    expectedRevision?: number;
  },
): Promise<MutateMessageResult> {
  const [found] = await tx
    .select({ matchId: messages.matchId })
    .from(messages)
    .where(eq(messages.id, input.messageId))
    .limit(1);
  if (!found) return { status: "not_found" };

  const locked = await lockMembership(tx, found.matchId, input.senderId);
  if (!locked.ok) {
    return { status: locked.code === "SAFETY_BLOCKED" ? "safety_blocked" : "not_found" };
  }
  const match = locked.match;

  const [row] = await tx
    .select()
    .from(messages)
    .where(eq(messages.id, input.messageId))
    .for("update")
    .limit(1);
  if (!row || row.sender !== input.senderId || row.deletedAt) {
    return { status: "not_found" };
  }
  if (input.expectedRevision !== undefined && row.revision !== input.expectedRevision) {
    return { status: "conflict" };
  }
  if (row.body === input.body) {
    return { status: "unchanged", message: toCanonical(row) };
  }

  const sequence = await nextSequence(tx, row.matchId);
  const now = new Date();
  const revision = row.revision + 1;

  const [updated] = await tx
    .update(messages)
    .set({ body: input.body, editedAt: now, revision })
    .where(and(eq(messages.id, row.id), eq(messages.revision, row.revision)))
    .returning();
  if (!updated) return { status: "conflict" };

  const event = await appendEvent(tx, {
    conversationId: row.matchId,
    sequence,
    type: "message.edited",
    entityId: row.id,
    actorId: input.senderId,
    revision,
    payload: {
      messageId: row.id,
      body: input.body,
      revision,
      editedAt: now.toISOString(),
    },
    createdAt: now,
  });

  await tx
    .update(conversationInbox)
    .set({
      lastPreview: input.body.slice(0, 200),
      revision: sql`${conversationInbox.revision} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(conversationInbox.matchId, row.matchId),
        eq(conversationInbox.lastMessageId, row.id),
      ),
    );

  await enqueueOutbox(tx, {
    conversationId: row.matchId,
    topic: "message.edited",
    payload: {
      eventId: event.eventId,
      conversationId: row.matchId,
      sequence,
      messageId: row.id,
      recipientId: match.otherId,
    },
  });

  return { status: "ok", message: toCanonical(updated), sequence };
}

/** Delete for everyone: tombstone wins, content is stripped, object queued for deletion. */
export async function deleteMessage(
  tx: Tx,
  input: { messageId: string; senderId: string },
): Promise<MutateMessageResult> {
  const [found] = await tx
    .select({ matchId: messages.matchId })
    .from(messages)
    .where(eq(messages.id, input.messageId))
    .limit(1);
  if (!found) return { status: "not_found" };

  const locked = await lockMembership(tx, found.matchId, input.senderId);
  if (!locked.ok) {
    return { status: locked.code === "SAFETY_BLOCKED" ? "safety_blocked" : "not_found" };
  }
  const match = locked.match;

  const [row] = await tx
    .select()
    .from(messages)
    .where(eq(messages.id, input.messageId))
    .for("update")
    .limit(1);
  if (!row || row.sender !== input.senderId) return { status: "not_found" };
  if (row.deletedAt) return { status: "unchanged", message: toCanonical(row) };

  const sequence = await nextSequence(tx, row.matchId);
  const now = new Date();
  const revision = row.revision + 1;
  const mediaKey = row.mediaKey;

  const [updated] = await tx
    .update(messages)
    .set({
      deletedAt: now,
      body: "",
      mediaKey: null,
      mediaMime: null,
      durationMs: null,
      revision,
    })
    .where(and(eq(messages.id, row.id), eq(messages.revision, row.revision)))
    .returning();
  if (!updated) return { status: "conflict" };

  if (mediaKey) {
    await enqueueObjectDeletion(tx, {
      objectKey: mediaKey,
      reason: "message deleted",
      userId: input.senderId,
      subjectId: row.matchId,
    });
  }

  const event = await appendEvent(tx, {
    conversationId: row.matchId,
    sequence,
    type: "message.deleted",
    entityId: row.id,
    actorId: input.senderId,
    revision,
    payload: { messageId: row.id, revision, deletedAt: now.toISOString() },
    createdAt: now,
  });

  await tx
    .update(conversationInbox)
    .set({
      lastPreview: sql`case when ${conversationInbox.lastMessageId} = ${row.id} then null else ${conversationInbox.lastPreview} end`,
      revision: sql`${conversationInbox.revision} + 1`,
      updatedAt: now,
    })
    .where(eq(conversationInbox.matchId, row.matchId));

  await enqueueOutbox(tx, {
    conversationId: row.matchId,
    topic: "message.deleted",
    payload: {
      eventId: event.eventId,
      conversationId: row.matchId,
      sequence,
      messageId: row.id,
      recipientId: match.otherId,
    },
  });

  return { status: "ok", message: toCanonical(updated), sequence };
}

/** Delete for me: hidden only for the caller; other members never see the hide. */
export async function hideMessage(
  tx: Tx,
  input: { messageId: string; userId: string },
): Promise<MutateMessageResult> {
  const [found] = await tx
    .select({ matchId: messages.matchId })
    .from(messages)
    .where(eq(messages.id, input.messageId))
    .limit(1);
  if (!found) return { status: "not_found" };

  const locked = await lockMembership(tx, found.matchId, input.userId, {
    allowBlocked: true,
  });
  if (!locked.ok) return { status: "not_found" };
  const match = locked.match;

  const [row] = await tx
    .select()
    .from(messages)
    .where(eq(messages.id, input.messageId))
    .limit(1);
  if (!row) return { status: "not_found" };

  const inserted = await tx
    .insert(messageHides)
    .values({ messageId: row.id, userId: input.userId })
    .onConflictDoNothing()
    .returning({ messageId: messageHides.messageId });
  if (inserted.length === 0) return { status: "unchanged", message: toCanonical(row) };

  const sequence = await nextSequence(tx, row.matchId);
  const now = new Date();
  const event = await appendEvent(tx, {
    conversationId: row.matchId,
    sequence,
    type: "message.hidden",
    entityId: row.id,
    actorId: input.userId,
    revision: row.revision,
    payload: { messageId: row.id },
    createdAt: now,
  });

  // Repair the caller's inbox preview and unread count after the hide.
  const [lastVisible] = await tx
    .select({
      id: messages.id,
      body: messages.body,
      kind: messages.kind,
      sender: messages.sender,
      createdAt: messages.createdAt,
      deletedAt: messages.deletedAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.matchId, row.matchId),
        sql`not exists (select 1 from message_hides h where h.message_id = ${messages.id} and h.user_id = ${input.userId})`,
      ),
    )
    .orderBy(desc(messages.sequence))
    .limit(1);

  const [unread] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(messages)
    .where(
      and(
        eq(messages.matchId, row.matchId),
        ne(messages.sender, input.userId),
        isNull(messages.readAt),
        isNull(messages.deletedAt),
        sql`not exists (select 1 from message_hides h where h.message_id = ${messages.id} and h.user_id = ${input.userId})`,
      ),
    );

  await tx
    .insert(conversationInbox)
    .values({
      matchId: row.matchId,
      userId: input.userId,
      lastActivityAt: lastVisible?.createdAt ?? now,
      lastMessageAt: lastVisible?.createdAt ?? null,
      lastMessageId: lastVisible?.id ?? null,
      lastPreview: lastVisible ? previewFor(lastVisible) : null,
      lastFromMe: lastVisible ? lastVisible.sender === input.userId : false,
      lastKind: lastVisible?.kind ?? null,
      unreadCount: Number(unread?.count ?? 0),
      revision: 1,
    })
    .onConflictDoUpdate({
      target: [conversationInbox.matchId, conversationInbox.userId],
      set: {
        lastMessageAt: lastVisible?.createdAt ?? null,
        lastMessageId: lastVisible?.id ?? null,
        lastPreview: lastVisible ? previewFor(lastVisible) : null,
        lastFromMe: lastVisible ? lastVisible.sender === input.userId : false,
        lastKind: lastVisible?.kind ?? null,
        unreadCount: Number(unread?.count ?? 0),
        revision: sql`${conversationInbox.revision} + 1`,
        updatedAt: now,
      },
    });

  await enqueueOutbox(tx, {
    conversationId: row.matchId,
    topic: "message.hidden",
    payload: {
      eventId: event.eventId,
      conversationId: row.matchId,
      sequence,
      messageId: row.id,
      recipientId: match.otherId,
    },
  });

  return { status: "ok", message: toCanonical(row), sequence };
}

export type ReceiptResult =
  | { status: "ok"; state: ReceiptState; advanced: boolean }
  | { status: "not_found" }
  | { status: "safety_blocked" };

/**
 * Monotonic delivered/seen high watermark. Only a confirmed contiguous
 * displayed sequence advances seen; replaying an older value is a no-op.
 */
export async function updateReceipt(
  tx: Tx,
  input: {
    matchId: string;
    userId: string;
    kind: "delivered" | "read";
    sequence?: number;
  },
): Promise<ReceiptResult> {
  const locked = await lockMembership(tx, input.matchId, input.userId, {
    allowBlocked: true,
  });
  if (!locked.ok) {
    return { status: locked.code === "SAFETY_BLOCKED" ? "safety_blocked" : "not_found" };
  }
  const { match } = locked;

  // One round trip loads the stream watermark plus both inbox receipt rows.
  // Previously this path did stream upsert + stream select + inbox upsert +
  // own select + partner select (five queries).
  const rows = await tx
    .select({
      userId: conversationInbox.userId,
      read: conversationInbox.lastReadSequence,
      delivered: conversationInbox.lastDeliveredSequence,
      lastSequence: conversationStreams.lastSequence,
    })
    .from(matches)
    .leftJoin(conversationStreams, eq(conversationStreams.conversationId, matches.id))
    .leftJoin(
      conversationInbox,
      and(
        eq(conversationInbox.matchId, matches.id),
        inArray(conversationInbox.userId, [input.userId, match.otherId]),
      ),
    )
    .where(eq(matches.id, match.id));
  const mineBefore = rows.find((row) => row.userId === input.userId);
  const partnerRow = rows.find((row) => row.userId === match.otherId);
  const lastSequence = Number(rows[0]?.lastSequence ?? 0);
  const requested = input.sequence ?? lastSequence;
  const sequence = Math.max(0, Math.min(lastSequence, Math.floor(requested)));

  const priorRead = Number(mineBefore?.read ?? 0);
  const priorDelivered = Number(mineBefore?.delivered ?? 0);
  const nextDelivered = Math.max(priorDelivered, sequence);
  const nextRead = input.kind === "read" ? Math.max(priorRead, sequence) : priorRead;

  const advanced =
    input.kind === "read" ? nextRead > priorRead : nextDelivered > priorDelivered;

  const now = new Date();

  // Only create the inbox row when it does not already exist (for example a
  // receipt on a legacy match before projection backfill).
  if (!mineBefore) {
    await tx
      .insert(conversationInbox)
      .values({ matchId: match.id, userId: input.userId })
      .onConflictDoNothing();
  }

  if (input.kind === "read") {
    // Set-based unread recomputation inside the inbox update (no separate
    // count round trip).
    const unreadCount = sql<number>`(
      select count(*)::int from messages
      where ${messages.matchId} = ${match.id}::uuid
        and ${messages.sender} <> ${input.userId}
        and ${messages.sequence} > ${nextRead}
        and ${messages.deletedAt} is null
        and not exists (
          select 1 from message_hides h
          where h.message_id = ${messages.id} and h.user_id = ${input.userId}
        )
    )`;
    await tx
      .update(conversationInbox)
      .set({
        lastReadSequence: nextRead,
        lastDeliveredSequence: nextDelivered,
        unreadCount,
        revision: sql`${conversationInbox.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(conversationInbox.matchId, match.id),
          eq(conversationInbox.userId, input.userId),
        ),
      );

    if (advanced) {
      // Set-based compatibility with the old 2s poll reading messages.read_at.
      await tx
        .update(messages)
        .set({ readAt: now })
        .where(
          and(
            eq(messages.matchId, match.id),
            ne(messages.sender, input.userId),
            isNull(messages.readAt),
            sql`${messages.sequence} <= ${sequence}`,
          ),
        );
    }
  } else if (advanced) {
    await tx
      .update(conversationInbox)
      .set({
        lastDeliveredSequence: nextDelivered,
        revision: sql`${conversationInbox.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(conversationInbox.matchId, match.id),
          eq(conversationInbox.userId, input.userId),
        ),
      );
  }

  if (advanced) {
    const streamSeq = await nextSequence(tx, match.id);
    const event = await appendEvent(tx, {
      conversationId: match.id,
      sequence: streamSeq,
      type: input.kind === "read" ? "receipt.read" : "receipt.delivered",
      entityId: null,
      actorId: input.userId,
      revision: 1,
      payload: { userId: input.userId, sequence: nextDelivered },
      createdAt: now,
    });
    await enqueueOutbox(tx, {
      conversationId: match.id,
      topic: input.kind === "read" ? "receipt.read" : "receipt.delivered",
      payload: {
        eventId: event.eventId,
        conversationId: match.id,
        sequence: streamSeq,
        recipientId: match.otherId,
      },
    });
  }

  return {
    status: "ok",
    advanced,
    state: {
      myReadSequence: nextRead,
      myDeliveredSequence: nextDelivered,
      partnerReadSequence: Number(partnerRow?.read ?? 0),
      partnerDeliveredSequence: Number(partnerRow?.delivered ?? 0),
    },
  };
}

/**
 * Contiguous replay after `after` (exclusive). Events for another member's
 * hidden messages are masked as `noop` so the cursor stays contiguous without
 * leaking the other member's private hide list.
 */
export async function syncConversation(
  input: {
    matchId: string;
    userId: string;
    after: number;
    limit?: number;
  },
  dbOverride?: Database,
): Promise<SyncPage | null> {
  const db = dbOverride ?? getDb();
  // Membership + stream watermark in one round trip (3 -> 2 queries for a
  // sync page). The left join still yields the match when no stream exists.
  const [match] = await db
    .select({
      id: matches.id,
      userA: matches.userA,
      userB: matches.userB,
      lastSequence: conversationStreams.lastSequence,
      minReplaySequence: conversationStreams.minReplaySequence,
    })
    .from(matches)
    .leftJoin(conversationStreams, eq(conversationStreams.conversationId, matches.id))
    .where(eq(matches.id, input.matchId))
    .limit(1);
  if (!match) return null;
  if (match.userA !== input.userId && match.userB !== input.userId) return null;

  const limit = Math.max(1, Math.min(MAX_SYNC_PAGE, Math.floor(input.limit ?? 100)));
  const after = Math.max(0, Math.floor(input.after));

  const lastSequence = Number(match.lastSequence ?? 0);
  const minReplay = Number(match.minReplaySequence ?? 1);

  if (after > lastSequence) {
    return { reset: true, nextCursor: lastSequence, snapshotRequired: true };
  }
  if (after < minReplay - 1) {
    return { reset: true, nextCursor: after, snapshotRequired: true };
  }

  const rows = await db
    .select()
    .from(messageEvents)
    .where(
      and(eq(messageEvents.conversationId, match.id), gt(messageEvents.sequence, after)),
    )
    .orderBy(asc(messageEvents.sequence))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const events: EventEnvelope[] = page.map((row) => {
    const masked = row.type === "message.hidden" && row.actorId !== input.userId;
    return {
      v: 1,
      eventId: row.eventId,
      type: masked ? "noop" : row.type,
      conversationId: row.conversationId,
      seq: Number(row.sequence),
      entityId: masked ? null : row.entityId,
      actorId: row.actorId,
      revision: row.revision,
      occurredAt: row.createdAt.toISOString(),
      payload: masked ? {} : row.payload,
    };
  });

  return {
    reset: false,
    events,
    nextCursor: events.length > 0 ? events[events.length - 1]!.seq : after,
    hasMore,
  };
}

/** Bounded backward history by sequence; separate from event replay. */
export async function historyPage(
  input: {
    matchId: string;
    userId: string;
    beforeSequence?: number | null;
    limit?: number;
  },
  dbOverride?: Database,
): Promise<{ messages: CanonicalMessage[]; hasMore: boolean } | null> {
  const db = dbOverride ?? getDb();
  const [match] = await db
    .select({ id: matches.id, userA: matches.userA, userB: matches.userB })
    .from(matches)
    .where(eq(matches.id, input.matchId))
    .limit(1);
  if (!match) return null;
  if (match.userA !== input.userId && match.userB !== input.userId) return null;

  const limit = Math.max(1, Math.min(MAX_HISTORY_PAGE, Math.floor(input.limit ?? 50)));
  const before =
    input.beforeSequence && input.beforeSequence > 0
      ? Math.floor(input.beforeSequence)
      : null;

  const rows = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.matchId, match.id),
        before ? sql`${messages.sequence} < ${before}` : undefined,
        sql`not exists (select 1 from message_hides h where h.message_id = ${messages.id} and h.user_id = ${input.userId})`,
      ),
    )
    .orderBy(desc(messages.sequence))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = (hasMore ? rows.slice(0, limit) : rows).reverse();

  return { messages: page.map(toCanonical), hasMore };
}

/** Reads the monotonic receipt state for the thread page. */
export async function receiptState(
  matchId: string,
  userId: string,
  partnerId: string,
  dbOverride?: Database,
): Promise<ReceiptState> {
  const db = dbOverride ?? getDb();
  const rows = await db
    .select({
      userId: conversationInbox.userId,
      read: conversationInbox.lastReadSequence,
      delivered: conversationInbox.lastDeliveredSequence,
    })
    .from(conversationInbox)
    .where(
      and(
        eq(conversationInbox.matchId, matchId),
        inArray(conversationInbox.userId, [userId, partnerId]),
      ),
    );

  const mine = rows.find((row) => row.userId === userId);
  const theirs = rows.find((row) => row.userId === partnerId);
  return {
    myReadSequence: Number(mine?.read ?? 0),
    myDeliveredSequence: Number(mine?.delivered ?? 0),
    partnerReadSequence: Number(theirs?.read ?? 0),
    partnerDeliveredSequence: Number(theirs?.delivered ?? 0),
  };
}

/**
 * Rebuilds inbox projection rows from canonical messages for one match.
 * Used by the backfill verifier and after buying storage layout changes.
 */
export async function rebuildInboxForMatch(tx: Tx, matchId: string): Promise<void> {
  const [match] = await tx
    .select({ userA: matches.userA, userB: matches.userB })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);
  if (!match) return;

  for (const userId of [match.userA, match.userB]) {
    const [last] = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.matchId, matchId),
          sql`not exists (select 1 from message_hides h where h.message_id = ${messages.id} and h.user_id = ${userId})`,
        ),
      )
      .orderBy(desc(messages.sequence))
      .limit(1);

    const [unread] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(
        and(
          eq(messages.matchId, matchId),
          ne(messages.sender, userId),
          isNull(messages.readAt),
          isNull(messages.deletedAt),
          sql`not exists (select 1 from message_hides h where h.message_id = ${messages.id} and h.user_id = ${userId})`,
        ),
      );

    const [readRow] = await tx
      .select({ maxSeq: sql<number | null>`max(${messages.sequence})` })
      .from(messages)
      .where(
        and(
          eq(messages.matchId, matchId),
          ne(messages.sender, userId),
          sql`${messages.readAt} is not null`,
        ),
      );

    const [existing] = await tx
      .select({
        read: conversationInbox.lastReadSequence,
        delivered: conversationInbox.lastDeliveredSequence,
      })
      .from(conversationInbox)
      .where(
        and(eq(conversationInbox.matchId, matchId), eq(conversationInbox.userId, userId)),
      )
      .limit(1);

    const readSeq = Math.max(Number(existing?.read ?? 0), Number(readRow?.maxSeq ?? 0));

    await tx
      .insert(conversationInbox)
      .values({
        matchId,
        userId,
        lastActivityAt: last?.createdAt ?? new Date(),
        lastMessageAt: last?.createdAt ?? null,
        lastMessageId: last?.id ?? null,
        lastPreview: last ? previewFor(last) : null,
        lastFromMe: last ? last.sender === userId : false,
        lastKind: last?.kind ?? null,
        unreadCount: Number(unread?.count ?? 0),
        lastReadSequence: readSeq,
        lastDeliveredSequence: Math.max(Number(existing?.delivered ?? 0), readSeq),
        revision: 1,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [conversationInbox.matchId, conversationInbox.userId],
        set: {
          lastActivityAt: last?.createdAt ?? new Date(),
          lastMessageAt: last?.createdAt ?? null,
          lastMessageId: last?.id ?? null,
          lastPreview: last ? previewFor(last) : null,
          lastFromMe: last ? last.sender === userId : false,
          lastKind: last?.kind ?? null,
          unreadCount: Number(unread?.count ?? 0),
          lastReadSequence: readSeq,
          lastDeliveredSequence: Math.max(Number(existing?.delivered ?? 0), readSeq),
          revision: sql`${conversationInbox.revision} + 1`,
          updatedAt: new Date(),
        },
      });
  }
}

/** Exposed for the cleanup worker and tests. */
export async function claimOutboxBatch(
  limit = 50,
  dbOverride?: Database,
  filter?: (row: typeof outboxEvents.$inferSelect) => boolean,
  /** Mesh mode: only rows whose conversation partition is owned by this node. */
  partitionKeys?: string[],
): Promise<(typeof outboxEvents.$inferSelect)[]> {
  const db = dbOverride ?? getDb();
  const now = new Date();
  if (filter && partitionKeys && partitionKeys.length === 0) return [];
  return db.transaction(async (tx) => {
    if (!filter) {
      // Set-based claim: one statement selects with SKIP LOCKED and leases the
      // whole batch (previously 1 select + N per-row updates).
      const leaseUntil = new Date(Date.now() + 60_000).toISOString();
      const result = await tx.execute(sql`
        with candidate as (
          select id from outbox_events
          where status in ('pending', 'leased')
            and available_at <= ${now.toISOString()}::timestamptz
            and (status = 'pending' or lease_until <= ${now.toISOString()}::timestamptz)
          order by created_at asc
          limit ${limit}
          for update skip locked
        )
        update outbox_events o
        set status = 'leased',
            attempts = o.attempts + 1,
            lease_until = ${leaseUntil}::timestamptz,
            lease_token = gen_random_uuid()
        from candidate c
        where o.id = c.id
        returning o.id, o.conversation_id, o.topic, o.payload, o.status,
                  o.attempts, o.available_at, o.lease_until, o.lease_token,
                  o.dedupe_key, o.coalesced_count, o.created_at,
                  o.published_at, o.last_error
      `);
      const raw = (
        Array.isArray(result)
          ? result
          : ((result as unknown as { rows?: unknown[] }).rows ?? [])
      ) as Array<Record<string, unknown>>;
      return raw.map((row) => ({
        id: String(row.id),
        conversationId: row.conversation_id ? String(row.conversation_id) : null,
        topic: String(row.topic),
        payload: (row.payload ?? {}) as Record<string, unknown>,
        status: String(row.status),
        attempts: Number(row.attempts),
        availableAt: new Date(row.available_at as string | Date),
        leaseUntil: row.lease_until ? new Date(row.lease_until as string | Date) : null,
        leaseToken: row.lease_token ? String(row.lease_token) : null,
        dedupeKey: row.dedupe_key ? String(row.dedupe_key) : null,
        coalescedCount: Number(row.coalesced_count ?? 0),
        createdAt: new Date(row.created_at as string | Date),
        publishedAt: row.published_at
          ? new Date(row.published_at as string | Date)
          : null,
        lastError: row.last_error ? String(row.last_error) : null,
      }));
    }

    // Partition ownership must be filtered before LIMIT. Otherwise rows for
    // other partitions (or orphaned old rows that this node does not own) fill
    // the batch and the JS filter drops them, starving every owned conversation.
    const partitionCondition = partitionKeys
      ? sql`(${outboxEvents.conversationId} is null or ('conv-' || left(encode(sha256(convert_to(${outboxEvents.conversationId}::text, 'UTF8')), 'hex'), 2)) in (${sql.join(
          partitionKeys.map((key) => sql`${key}`),
          sql`, `,
        )}))`
      : undefined;
    const rows = await tx
      .select()
      .from(outboxEvents)
      .where(
        and(
          inArray(outboxEvents.status, ["pending", "leased"]),
          lte(outboxEvents.availableAt, now),
          // Reclaim rows whose worker died or stalled past the 60s lease.
          or(eq(outboxEvents.status, "pending"), lte(outboxEvents.leaseUntil, now)),
          partitionCondition,
        ),
      )
      .orderBy(asc(outboxEvents.createdAt))
      .limit(limit)
      .for("update", { skipLocked: true });

    const claimed: (typeof outboxEvents.$inferSelect)[] = [];
    for (const row of rows) {
      if (!filter(row)) continue;
      const leaseToken = randomUUID();
      const [updated] = await tx
        .update(outboxEvents)
        .set({
          status: "leased",
          attempts: row.attempts + 1,
          leaseUntil: new Date(Date.now() + 60_000),
          leaseToken,
        })
        .where(eq(outboxEvents.id, row.id))
        .returning();
      if (updated) claimed.push(updated);
    }
    return claimed;
  });
}

/** Locks the match row for a lifecycle mutation (unmatch/block). */
export async function lockedMatchForUser(
  tx: Tx,
  matchId: string,
  userId: string,
): Promise<LockedMatch | null> {
  const locked = await lockMembership(tx, matchId, userId, { allowBlocked: true });
  return locked.ok ? locked.match : null;
}

/**
 * Deletes a match inside a caller transaction after queuing every attachment
 * it holds for durable object deletion. The caller deletes the match row (or
 * this helper does); media keys are captured before the cascade removes rows.
 */
export async function enqueueMatchMediaDeletion(
  tx: Tx,
  input: { matchId: string; actorId: string; reason: string },
): Promise<number> {
  const mediaRows = await tx
    .select({ mediaKey: messages.mediaKey })
    .from(messages)
    .where(
      and(eq(messages.matchId, input.matchId), sql`${messages.mediaKey} is not null`),
    );
  for (const row of mediaRows) {
    if (row.mediaKey) {
      await enqueueObjectDeletion(tx, {
        objectKey: row.mediaKey,
        reason: input.reason,
        userId: input.actorId,
        subjectId: input.matchId,
      });
    }
  }
  return mediaRows.length;
}

export { rowsAffected };
