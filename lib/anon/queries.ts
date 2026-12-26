import { and, asc, desc, eq, gt, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { anonMessages, anonQueue, anonThreads } from "@/lib/db/schema";

/**
 * Anonymous chat read models.
 *
 * A thread lives for twelve hours from pairing. Nothing else in the app reads
 * these tables, and no query here ever returns the other person's id, name or
 * photo — that is the feature, not an omission.
 */

export const ANON_THREAD_HOURS = 12;
export const ANON_MESSAGE_PAGE = 300;

const liveWindow = sql`${anonThreads.createdAt} > now() - interval '12 hours'`;

export type AnonThreadView = {
  id: string;
  topic: string;
  status: string;
  createdAt: Date;
  endedAt: Date | null;
  endedByMe: boolean;
  partnerId: string;
};

export type AnonSender = "me" | "them";

export type AnonMessageView = {
  id: string;
  body: string;
  sender: AnonSender;
  createdAt: Date;
};

export async function getActiveAnonThread(
  userId: string,
): Promise<AnonThreadView | null> {
  const [row] = await getDb()
    .select({
      id: anonThreads.id,
      topic: anonThreads.topic,
      status: anonThreads.status,
      createdAt: anonThreads.createdAt,
      endedAt: anonThreads.endedAt,
      endedBy: anonThreads.endedBy,
      userA: anonThreads.userA,
      userB: anonThreads.userB,
    })
    .from(anonThreads)
    .where(
      and(
        or(eq(anonThreads.userA, userId), eq(anonThreads.userB, userId)),
        eq(anonThreads.status, "active"),
        liveWindow,
      ),
    )
    .orderBy(desc(anonThreads.createdAt))
    .limit(1);

  if (!row) return null;

  return {
    id: row.id,
    topic: row.topic,
    status: row.status,
    createdAt: row.createdAt,
    endedAt: row.endedAt,
    endedByMe: row.endedBy === userId,
    partnerId: row.userA === userId ? row.userB : row.userA,
  };
}

/**
 * Opening thread: loads the NEWEST `limit` messages (descending limit, then
 * reversed). The old query loaded the OLDEST 300 ascending, so a long
 * conversation opened on stale history and silently truncated new messages.
 */
export async function getAnonThread(
  id: string,
  userId: string,
): Promise<{
  thread: AnonThreadView;
  messages: AnonMessageView[];
  hasMore: boolean;
} | null> {
  const [row] = await getDb()
    .select({
      id: anonThreads.id,
      topic: anonThreads.topic,
      status: anonThreads.status,
      createdAt: anonThreads.createdAt,
      endedAt: anonThreads.endedAt,
      endedBy: anonThreads.endedBy,
      userA: anonThreads.userA,
      userB: anonThreads.userB,
    })
    .from(anonThreads)
    .where(eq(anonThreads.id, id))
    .limit(1);

  if (!row) return null;
  if (row.userA !== userId && row.userB !== userId) return null;

  const rows = await getDb()
    .select({
      id: anonMessages.id,
      body: anonMessages.body,
      sender: sql<AnonSender>`case when ${anonMessages.sender} = ${userId} then 'me' else 'them' end`,
      createdAt: anonMessages.createdAt,
    })
    .from(anonMessages)
    .where(eq(anonMessages.threadId, id))
    .orderBy(desc(anonMessages.createdAt), desc(anonMessages.id))
    .limit(ANON_MESSAGE_PAGE + 1);

  const hasMore = rows.length > ANON_MESSAGE_PAGE;
  const messages = (hasMore ? rows.slice(0, ANON_MESSAGE_PAGE) : rows).reverse();

  return {
    thread: {
      id: row.id,
      topic: row.topic,
      status: row.status,
      createdAt: row.createdAt,
      endedAt: row.endedAt,
      endedByMe: row.endedBy === userId,
      partnerId: row.userA === userId ? row.userB : row.userA,
    },
    messages,
    hasMore,
  };
}

export async function getAnonMessages(
  threadId: string,
  userId: string,
  sinceIso?: string | null,
  afterId?: string | null,
): Promise<{ messages: AnonMessageView[]; status: string; hasMore: boolean } | null> {
  const [row] = await getDb()
    .select({
      id: anonThreads.id,
      status: anonThreads.status,
      userA: anonThreads.userA,
      userB: anonThreads.userB,
    })
    .from(anonThreads)
    .where(eq(anonThreads.id, threadId))
    .limit(1);

  if (!row) return null;
  if (row.userA !== userId && row.userB !== userId) return null;

  const since = sinceIso ? new Date(sinceIso) : null;
  const after = since && !Number.isNaN(since.getTime()) ? since : null;
  const parsedAfterId = afterId && /^[0-9a-f-]{36}$/i.test(afterId) ? afterId : null;

  const rows = await getDb()
    .select({
      id: anonMessages.id,
      body: anonMessages.body,
      sender: sql<AnonSender>`case when ${anonMessages.sender} = ${userId} then 'me' else 'them' end`,
      createdAt: anonMessages.createdAt,
    })
    .from(anonMessages)
    .where(
      and(
        eq(anonMessages.threadId, threadId),
        after
          ? parsedAfterId
            ? sql`(${anonMessages.createdAt}, ${anonMessages.id}) > (${after}, ${parsedAfterId}::uuid)`
            : sql`${anonMessages.createdAt} >= ${after}`
          : undefined,
      ),
    )
    .orderBy(asc(anonMessages.createdAt), asc(anonMessages.id))
    .limit(ANON_MESSAGE_PAGE + 1);

  const hasMore = rows.length > ANON_MESSAGE_PAGE;
  const messages = hasMore ? rows.slice(0, ANON_MESSAGE_PAGE) : rows;

  return { messages, status: row.status, hasMore };
}

export async function getQueueEntry(
  userId: string,
): Promise<{ topic: string; joinedAt: Date } | null> {
  const [row] = await getDb()
    .select({ topic: anonQueue.topic, joinedAt: anonQueue.joinedAt })
    .from(anonQueue)
    .where(eq(anonQueue.userId, userId))
    .limit(1);
  return row ?? null;
}

export { gt };
