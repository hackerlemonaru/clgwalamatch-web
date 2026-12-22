import { withDbFeature } from "@/lib/db/metrics";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { budgetReservations, providerNodes, realtimeSessions } from "@/lib/db/schema";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";
import {
  incrementUsageCounter,
  recordMonthlyActiveUser,
  USAGE_DIMENSIONS,
} from "@/lib/chatmesh/quota/counters";
import {
  combineAdmission,
  type AdmissionLevel,
  type QuotaAssessment,
} from "@/lib/chatmesh/quota/engine";
import { newAllocationId, signAssignmentGrant } from "./grant";

type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

export const CONNECTION_DIMENSION = "concurrent_connections";
export const CHANNEL_DIMENSION = "concurrent_channels";
const DEFAULT_TTL_SECONDS = 900;
const MAX_ACTIVE_SESSIONS_PER_USER = Math.max(
  1,
  Number(process.env.CHAT_REALTIME_MAX_SESSIONS_PER_USER ?? 8) || 8,
);

export type EligibleRealtimeNode = typeof providerNodes.$inferSelect;

export type NodeEligibility =
  | { ok: true; node: EligibleRealtimeNode }
  | { ok: false; code: "NOT_FOUND" | "NOT_ELIGIBLE" | "NOT_VERIFIED" };

/**
 * Full provider admission check shared by allocation, token issuance and
 * session registration (B53): approved, verified, realtime role, healthy or
 * warning, and not in a drain/stop admission state. Quota reservation is
 * handled separately by `allocateRealtimeSlot`.
 */
export async function eligibleRealtimeNode(
  db: Executor,
  providerId: string,
): Promise<NodeEligibility> {
  return withDbFeature("provider_routing", async () => {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(providerId)
    ) {
      return { ok: false, code: "NOT_FOUND" };
    }
    const [node] = await db
      .select()
      .from(providerNodes)
      .where(eq(providerNodes.id, providerId))
      .limit(1);
    if (!node || !node.roles.includes("realtime")) {
      return { ok: false, code: "NOT_FOUND" };
    }
    if (!node.ownerApproved) return { ok: false, code: "NOT_ELIGIBLE" };
    if (node.state !== "healthy" && node.state !== "warning") {
      return { ok: false, code: "NOT_ELIGIBLE" };
    }
    if (!node.verifiedAt) return { ok: false, code: "NOT_VERIFIED" };
    const assessments = await latestQuotaAssessments(db, node.id);
    const level = combineAdmission(assessments);
    if (level === "decline" || level === "drain" || level === "stop") {
      return { ok: false, code: "NOT_ELIGIBLE" };
    }
    return { ok: true, node };
  });
}

async function activeReserved(
  tx: Executor,
  nodeId: string,
  dimension: string,
  now: Date,
): Promise<number> {
  const rows = await tx.execute(sql`
    select coalesce(sum(amount), 0)::double precision as reserved
    from budget_reservations
    where node_id = ${nodeId}::uuid
      and dimension = ${dimension}
      and released_at is null
      and expires_at > ${now.toISOString()}::timestamptz
  `);
  const row = (
    Array.isArray(rows) ? rows[0] : (rows as { rows?: unknown[] }).rows?.[0]
  ) as { reserved?: number | string } | undefined;
  return Number(row?.reserved ?? 0);
}

function assessmentFor(
  assessments: QuotaAssessment[],
  dimension: string,
): QuotaAssessment | undefined {
  return assessments.find((item) => item.dimension === dimension);
}

export type AllocationResult =
  | {
      ok: true;
      allocationId: string;
      connectionId: string;
      grant: string;
      expiresAt: Date;
      providerNodeId: string;
      providerKind: string;
      channels: string[];
    }
  | {
      ok: false;
      code:
        | "NOT_FOUND"
        | "NOT_ELIGIBLE"
        | "NOT_VERIFIED"
        | "NO_QUOTA_SAMPLE"
        | "UNKNOWN_USAGE"
        | "DENIED"
        | "INSUFFICIENT_BUDGET";
      level?: AdmissionLevel | string;
    };

/**
 * Atomic connection + channel reservation and signed assignment (B47/B54).
 *
 * Locks the node quota key inside a transaction, recomputes the current
 * assessment and live active reservations for both dimensions, and inserts
 * reservation rows only when the safe budget (including the emergency
 * reserve) remains. 100 concurrent attempts against 10 remaining slots admit
 * at most 10. Reservations have a bounded expiry and are released on session
 * close, connection failure or expiry.
 */
export async function allocateRealtimeSlot(
  db: Database,
  input: {
    providerId: string;
    userId: string;
    sessionId?: string | null;
    channels: string[];
    ttlSeconds?: number;
    now?: Date;
  },
): Promise<AllocationResult> {
  const channels = [...new Set(input.channels)].slice(0, 64);
  if (channels.length === 0) return { ok: false, code: "NOT_FOUND" };
  const ttl = Math.max(30, Math.min(3600, input.ttlSeconds ?? DEFAULT_TTL_SECONDS));
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + ttl * 1000);
  const allocationId = newAllocationId();

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`quota-node:${input.providerId}`}))`,
    );
    const eligible = await eligibleRealtimeNode(
      tx as unknown as Executor,
      input.providerId,
    );
    if (!eligible.ok) return { ok: false as const, code: eligible.code };
    const node = eligible.node;
    const assessments = await latestQuotaAssessments(
      tx as unknown as Executor,
      node.id,
      now,
    );
    const required: { dimension: string; amount: number }[] = [
      { dimension: CONNECTION_DIMENSION, amount: 1 },
      { dimension: CHANNEL_DIMENSION, amount: channels.length },
    ];
    for (const requirement of required) {
      const assessment = assessmentFor(assessments, requirement.dimension);
      if (!assessment) {
        return { ok: false as const, code: "NO_QUOTA_SAMPLE" as const };
      }
      if (assessment.unknown) {
        return { ok: false as const, code: "UNKNOWN_USAGE" as const };
      }
      if (
        assessment.level === "decline" ||
        assessment.level === "drain" ||
        assessment.level === "stop"
      ) {
        return {
          ok: false as const,
          code: "DENIED" as const,
          level: assessment.level,
        };
      }
      if (assessment.usableRemaining === null) {
        return { ok: false as const, code: "UNKNOWN_USAGE" as const };
      }
      const active = await activeReserved(
        tx as unknown as Executor,
        node.id,
        requirement.dimension,
        now,
      );
      const remaining = assessment.usableRemaining - active;
      if (remaining < requirement.amount) {
        return {
          ok: false as const,
          code: "INSUFFICIENT_BUDGET" as const,
          level: assessment.level,
        };
      }
    }

    await tx.insert(budgetReservations).values([
      {
        nodeId: node.id,
        dimension: CONNECTION_DIMENSION,
        amount: 1,
        workload: "realtime:connection",
        ref: allocationId,
        expiresAt,
      },
      {
        nodeId: node.id,
        dimension: CHANNEL_DIMENSION,
        amount: channels.length,
        workload: "realtime:channels",
        ref: allocationId,
        expiresAt,
      },
    ]);
    // Durable month-to-date accounting: allocation count and distinct MAU.
    await incrementUsageCounter(
      tx as unknown as Parameters<typeof incrementUsageCounter>[0],
      {
        nodeId: node.id,
        dimension: USAGE_DIMENSIONS.connectionAllocations,
        periodStart: now,
      },
    );
    await recordMonthlyActiveUser(
      tx as unknown as Parameters<typeof recordMonthlyActiveUser>[0],
      {
        nodeId: node.id,
        userId: input.userId,
        periodStart: now,
      },
    );

    const signed = signAssignmentGrant({
      userId: input.userId,
      sessionId: input.sessionId ?? null,
      providerId: node.id,
      allocationId,
      channels,
      ttlSeconds: ttl,
      now: now.getTime(),
    });
    return {
      ok: true as const,
      allocationId,
      connectionId: allocationId,
      grant: signed.grant,
      expiresAt: signed.expiresAt ? new Date(signed.expiresAt) : expiresAt,
      providerNodeId: node.id,
      providerKind: node.kind,
      channels,
    };
  });
}

export type ConfirmLeaseResult =
  | { ok: true; session: typeof realtimeSessions.$inferSelect }
  | {
      ok: false;
      code:
        | "INVALID_GRANT"
        | "PROVIDER_MISMATCH"
        | "RESERVATION_MISSING"
        | "CONNECTION_OWNERSHIP_CONFLICT"
        | "TOO_MANY_CONNECTIONS";
    };

type GrantShape = {
  sub: string;
  sid: string | null;
  pid: string;
  aid: string;
  ch: string[];
  exp: number;
};

function sameChannelSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

/**
 * Confirms a connection lease after the client connected. Binds the server
 * allocation to the authenticated user, auth session, provider and channels;
 * a different authenticated user cannot overwrite another user's connection
 * record (B52).
 */
export async function confirmRealtimeLease(
  db: Database,
  input: {
    userId: string;
    sessionId?: string | null;
    providerId: string;
    connectionId: string;
    grant: GrantShape;
    channels: string[];
    ttlSeconds?: number;
  },
): Promise<ConfirmLeaseResult> {
  const channels = [...new Set(input.channels)].slice(0, 64);
  if (
    !input.grant ||
    input.grant.sub !== input.userId ||
    String(input.grant.sid ?? "") !== String(input.sessionId ?? "") ||
    input.grant.pid !== input.providerId ||
    input.grant.aid !== input.connectionId ||
    !sameChannelSet(input.grant.ch ?? [], channels) ||
    input.grant.exp * 1000 <= Date.now()
  ) {
    return { ok: false, code: "INVALID_GRANT" };
  }
  const ttl = Math.max(30, Math.min(3600, input.ttlSeconds ?? DEFAULT_TTL_SECONDS));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttl * 1000);
  const providerId = input.providerId;

  return db.transaction(async (tx) => {
    const eligible = await eligibleRealtimeNode(tx as unknown as Executor, providerId);
    if (!eligible.ok) {
      return { ok: false as const, code: "PROVIDER_MISMATCH" as const };
    }
    const node = eligible.node;
    const reservationRows = await tx
      .select({
        id: budgetReservations.id,
        expiresAt: budgetReservations.expiresAt,
      })
      .from(budgetReservations)
      .where(
        and(
          eq(budgetReservations.ref, input.connectionId),
          eq(budgetReservations.nodeId, node.id),
          isNull(budgetReservations.releasedAt),
          gt(budgetReservations.expiresAt, now),
        ),
      );
    if (reservationRows.length < 2) {
      return { ok: false as const, code: "RESERVATION_MISSING" as const };
    }

    const [existing] = await tx
      .select({ userId: realtimeSessions.userId })
      .from(realtimeSessions)
      .where(eq(realtimeSessions.connectionId, input.connectionId))
      .limit(1);
    if (existing && existing.userId !== input.userId) {
      return {
        ok: false as const,
        code: "CONNECTION_OWNERSHIP_CONFLICT" as const,
      };
    }
    if (!existing) {
      const activeRows = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(realtimeSessions)
        .where(
          and(
            eq(realtimeSessions.userId, input.userId),
            eq(realtimeSessions.state, "active"),
            gt(realtimeSessions.expiresAt, now),
          ),
        );
      if (Number(activeRows[0]?.count ?? 0) >= MAX_ACTIVE_SESSIONS_PER_USER) {
        return { ok: false as const, code: "TOO_MANY_CONNECTIONS" as const };
      }
    }

    const [row] = await tx
      .insert(realtimeSessions)
      .values({
        userId: input.userId,
        sessionId: input.sessionId ?? null,
        providerNodeId: node.id,
        providerKind: node.kind,
        connectionId: input.connectionId,
        allocationId: input.connectionId,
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
          providerNodeId: node.id,
          providerKind: node.kind,
          channels,
          state: "active",
          confirmedAt: now,
          lastSeenAt: now,
          lastRenewedAt: now,
          expiresAt,
          endedAt: null,
          revokedAt: null,
        },
        where: and(
          eq(realtimeSessions.userId, input.userId),
          eq(realtimeSessions.providerNodeId, node.id),
          eq(realtimeSessions.providerKind, node.kind),
        ),
      })
      .returning();
    if (!row) {
      return {
        ok: false as const,
        code: "CONNECTION_OWNERSHIP_CONFLICT" as const,
      };
    }
    await recordMonthlyActiveUser(
      tx as unknown as Parameters<typeof recordMonthlyActiveUser>[0],
      {
        nodeId: node.id,
        userId: input.userId,
        periodStart: now,
      },
    );

    await tx
      .update(budgetReservations)
      .set({ expiresAt })
      .where(
        and(
          eq(budgetReservations.ref, input.connectionId),
          isNull(budgetReservations.releasedAt),
        ),
      );

    return { ok: true as const, session: row };
  });
}

/** Releases a user's own lease and its connection/channel reservations. */
export async function releaseRealtimeAllocation(
  db: Database,
  input: { userId: string; connectionId: string },
): Promise<{ released: boolean; allocationId: string | null }> {
  const rows = await db
    .update(realtimeSessions)
    .set({ state: "closed", endedAt: new Date() })
    .where(
      and(
        eq(realtimeSessions.connectionId, input.connectionId),
        eq(realtimeSessions.userId, input.userId),
        eq(realtimeSessions.state, "active"),
      ),
    )
    .returning({ allocationId: realtimeSessions.allocationId });
  const allocationId = rows[0]?.allocationId ?? null;
  // Release reservations even when the connection never confirmed a session
  // (connection failure after allocation), so the slot returns immediately.
  const ref = allocationId ?? input.connectionId;
  const releasedReservations = await db
    .update(budgetReservations)
    .set({ releasedAt: new Date() })
    .where(and(eq(budgetReservations.ref, ref), isNull(budgetReservations.releasedAt)))
    .returning({ id: budgetReservations.id });
  return {
    released: rows.length > 0 || releasedReservations.length > 0,
    allocationId: ref,
  };
}

/** Maintenance: release expired reservations not already marked released. */
export async function releaseExpiredReservations(db: Database): Promise<number> {
  const now = new Date();
  const rows = await db
    .update(budgetReservations)
    .set({ releasedAt: now })
    .where(
      and(
        isNull(budgetReservations.releasedAt),
        sql`${budgetReservations.expiresAt} <= ${now}`,
      ),
    )
    .returning({ id: budgetReservations.id });
  return rows.length;
}
