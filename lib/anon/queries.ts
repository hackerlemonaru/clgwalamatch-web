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

/**
 * `sender` is the literal "me" or "them" — never a user id.
 *
 * The real UUID used to travel to the client so it could compare `sender ===
 * meId`. That is a deanonymisation bridge: the id is actionable, and like/report
 * accept a target id. The comparison now happens in SQL, so the wire cannot
 * carry an identity at all.
 */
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

export async function getAnonThread(
  id: string,
  userId: string,
): Promise<{ thread: AnonThreadView; messages: AnonMessageView[] } | null> {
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

  const messages = await getDb()
    .select({
      id: anonMessages.id,
      body: anonMessages.body,
      sender: sql<AnonSender>`case when ${anonMessages.sender} = ${userId} then 'me' else 'them' end`,
      createdAt: anonMessages.createdAt,
    })
    .from(anonMessages)
    .where(eq(anonMessages.threadId, id))
    .orderBy(asc(anonMessages.createdAt))
    .limit(300);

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
  };
}

export async function getAnonMessages(
  threadId: string,
  userId: string,
  sinceIso?: string | null,
): Promise<{ messages: AnonMessageView[]; status: string } | null> {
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

  const messages = await getDb()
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
        after ? gt(anonMessages.createdAt, after) : undefined,
      ),
    )
    .orderBy(asc(anonMessages.createdAt))
    .limit(300);

  return { messages, status: row.status };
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
