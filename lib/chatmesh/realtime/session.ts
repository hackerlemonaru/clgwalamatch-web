import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { realtimeSessions, sessions, users } from "@/lib/db/schema";

type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

export type RealtimeSessionInput = {
  userId: string;
  sessionId?: string | null;
  providerNodeId?: string | null;
  providerKind: string;
  connectionId: string;
  allocationId?: string | null;
  channels: string[];
  ttlSeconds?: number;
};

/**
 * Registers or refreshes one live connection lease.
 *
 * B52: connection ownership is bound to the authenticated user. A conflicting
 * write from a different user never updates the existing row; it returns null
 * so callers reject the assignment instead of silently taking over another
 * user's connection record.
 */
export async function registerRealtimeSession(db: Executor, input: RealtimeSessionInput) {
  const ttl = Math.max(30, Math.min(3600, input.ttlSeconds ?? 900));
  const expiresAt = new Date(Date.now() + ttl * 1000);
  const channels = [...new Set(input.channels)].slice(0, 32);
  const now = new Date();
  const [row] = await db
    .insert(realtimeSessions)
    .values({
      userId: input.userId,
      sessionId: input.sessionId ?? null,
      providerNodeId: input.providerNodeId ?? null,
      providerKind: input.providerKind,
      connectionId: input.connectionId,
      allocationId: input.allocationId ?? null,
      channels,
      state: "active",
      confirmedAt: now,
      lastSeenAt: now,
      lastRenewedAt: now,
      attachCount: 1,
      expiresAt,
    })
    .onConflictDoUpdate({
      target: realtimeSessions.connectionId,
      set: {
        sessionId: input.sessionId ?? null,
        providerNodeId: input.providerNodeId ?? null,
        providerKind: input.providerKind,
        channels,
        state: "active",
        lastSeenAt: now,
        lastRenewedAt: now,
        expiresAt,
        endedAt: null,
        revokedAt: null,
      },
      where: and(
        eq(realtimeSessions.userId, input.userId),
        eq(realtimeSessions.providerKind, input.providerKind),
      ),
    })
    .returning();
  return row ?? null;
}

export async function touchRealtimeSession(
  db: Executor,
  connectionId: string,
  extendSeconds = 0,
): Promise<void> {
  await db
    .update(realtimeSessions)
    .set({
      lastSeenAt: new Date(),
      ...(extendSeconds > 0
        ? { expiresAt: new Date(Date.now() + extendSeconds * 1000) }
        : {}),
    })
    .where(
      and(
        eq(realtimeSessions.connectionId, connectionId),
        eq(realtimeSessions.state, "active"),
      ),
    );
}

export async function endRealtimeSession(
  db: Executor,
  connectionId: string,
  state: "closed" | "revoked" = "closed",
): Promise<void> {
  await db
    .update(realtimeSessions)
    .set({
      state,
      endedAt: new Date(),
      ...(state === "revoked" ? { revokedAt: new Date() } : {}),
    })
    .where(
      and(
        eq(realtimeSessions.connectionId, connectionId),
        eq(realtimeSessions.state, "active"),
      ),
    );
}

/** Revokes every active lease for a user (logout, ban, delete, session revoke). */
export async function revokeUserRealtimeSessions(
  db: Executor,
  userId: string,
  sessionId?: string | null,
): Promise<number> {
  const rows = await db
    .update(realtimeSessions)
    .set({ state: "revoked", revokedAt: new Date(), endedAt: new Date() })
    .where(
      sessionId
        ? and(
            eq(realtimeSessions.userId, userId),
            eq(realtimeSessions.sessionId, sessionId),
            eq(realtimeSessions.state, "active"),
          )
        : and(eq(realtimeSessions.userId, userId), eq(realtimeSessions.state, "active")),
    )
    .returning({ id: realtimeSessions.id });
  return rows.length;
}

export async function expireStaleRealtimeSessions(db: Executor): Promise<number> {
  const rows = await db
    .update(realtimeSessions)
    .set({ state: "expired", endedAt: new Date() })
    .where(
      and(
        eq(realtimeSessions.state, "active"),
        sql`${realtimeSessions.expiresAt} <= now()`,
      ),
    )
    .returning({ id: realtimeSessions.id });
  return rows.length;
}

/** Active leases for one user, newest first. */
export async function activeRealtimeSessions(db: Executor, userId: string) {
  return db
    .select()
    .from(realtimeSessions)
    .where(
      and(
        eq(realtimeSessions.userId, userId),
        eq(realtimeSessions.state, "active"),
        gt(realtimeSessions.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(realtimeSessions.lastSeenAt));
}

/** Provider node ids that currently serve a specific opaque channel. */
export async function providersForChannel(
  db: Executor,
  channel: string,
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ nodeId: realtimeSessions.providerNodeId })
    .from(realtimeSessions)
    .where(
      and(
        eq(realtimeSessions.state, "active"),
        gt(realtimeSessions.expiresAt, new Date()),
        sql`${realtimeSessions.channels} ? ${channel}`,
      ),
    );
  return rows
    .map((row) => row.nodeId)
    .filter((id): id is string => typeof id === "string");
}

/** Provider node ids serving a user's own channel. */
export async function providersForUser(db: Executor, userId: string): Promise<string[]> {
  const rows = await activeRealtimeSessions(db, userId);
  return [
    ...new Set(
      rows
        .map((row) => row.providerNodeId)
        .filter((id): id is string => typeof id === "string"),
    ),
  ];
}

export async function countActiveRealtimeSessions(db: Executor): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(realtimeSessions)
    .where(
      and(
        eq(realtimeSessions.state, "active"),
        gt(realtimeSessions.expiresAt, new Date()),
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Gateway/server-side validation: token is already signature-checked by the
 * caller; this confirms the user is not deleted/banned and, when sid is set,
 * that the Better Auth session (and realtime lease) was not revoked.
 */
export async function isRealtimeSessionValid(
  db: Executor,
  input: { userId: string; sessionId?: string; connectionTokenId?: string },
): Promise<{ active: boolean; reason: string }> {
  const [user] = await db
    .select({
      id: users.id,
      deletedAt: users.deletedAt,
      accountStatus: users.accountStatus,
    })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!user) return { active: false, reason: "user_not_found" };
  if (user.deletedAt) return { active: false, reason: "account_deleted" };
  if (user.accountStatus === "banned" || user.accountStatus === "frozen") {
    return { active: false, reason: "account_" + user.accountStatus };
  }
  if (input.sessionId) {
    const [session] = await db
      .select({ id: sessions.id, expiresAt: sessions.expiresAt })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .limit(1);
    if (!session) return { active: false, reason: "session_revoked" };
    if (session.expiresAt.getTime() <= Date.now()) {
      return { active: false, reason: "session_expired" };
    }
    const revoked = await db
      .select({ id: realtimeSessions.id })
      .from(realtimeSessions)
      .where(
        and(
          eq(realtimeSessions.userId, input.userId),
          eq(realtimeSessions.sessionId, input.sessionId),
          eq(realtimeSessions.state, "revoked"),
        ),
      )
      .limit(1);
    if (revoked.length > 0) return { active: false, reason: "realtime_session_revoked" };
  }
  return { active: true, reason: "ok" };
}

/** Ends all realtime leases when auth sessions are deleted/revoked. */
export async function revokeRealtimeForUsers(
  db: Executor,
  userIds: string[],
): Promise<number> {
  if (userIds.length === 0) return 0;
  const rows = await db
    .update(realtimeSessions)
    .set({ state: "revoked", revokedAt: new Date(), endedAt: new Date() })
    .where(
      and(
        inArray(realtimeSessions.userId, userIds),
        eq(realtimeSessions.state, "active"),
      ),
    )
    .returning({ id: realtimeSessions.id });
  return rows.length;
}
