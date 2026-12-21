import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { LOGIN_EVENT_TTL_DAYS } from "@/lib/safety/login-events";
import { sweepCalls } from "@/lib/calls/service";
import { getDb } from "@/lib/db";
import { anonQueue, loginEvents, rateLimitBuckets, users } from "@/lib/db/schema";
import { pruneIdempotencyKeys } from "@/lib/idempotency";
import {
  expireAttachmentIntents,
  pendingDeletionCount,
  processDeletionJobs,
} from "@/lib/media/cleanup";
import { dispatchOutbox, pruneNotificationHints } from "@/lib/chatmesh/realtime/dispatch";
import {
  meshAppRoutingEnabled,
  reconcileAccountErasureRequests,
  runReconciliationJobs,
} from "@/lib/chatmesh/dbmesh/app-router";
import {
  pruneReplicationLog,
  sweepReplicationWork,
} from "@/lib/chatmesh/dbmesh/replication";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The scheduled maintenance job: retention, cleanup and durable queues.
 * Called once a day by the Vercel cron (or a laptop timer) with
 * `Authorization: Bearer $CRON_SECRET`. Idempotent; returns counts only.
 * Outbox fan-out also runs via after() hooks on message/receipt mutations, so
 * realtime hints do not wait for this daily job.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization") ?? "";
  if (!secret || authorization !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  const db = getDb();

  // 1. Sign-in log: hard delete past the documented retention window.
  const purgedLogins = await db
    .delete(loginEvents)
    .where(
      sql`${loginEvents.createdAt} < now() - (${LOGIN_EVENT_TTL_DAYS} * interval '1 day')`,
    )
    .returning({ id: loginEvents.id });

  // 2. Soft-deleted accounts: after the same window, the row actually goes.
  //    Deletion jobs have no FK to users, so pending object deletions survive
  //    the purge and keep retrying until storage confirms them.
  const purgedUsers = await db
    .delete(users)
    .where(
      sql`${users.deletedAt} is not null and ${users.deletedAt} < now() - (${LOGIN_EVENT_TTL_DAYS} * interval '1 day')`,
    )
    .returning({ id: users.id });

  // 3. Calls: close ghosts so the partial unique index never blocks a fresh ring.
  await sweepCalls();

  // 4. Durable object-deletion retries (unmatch, block, erasure, message delete).
  const deletions = await processDeletionJobs(100);

  // 5. Abandoned upload intents and stale anonymous queue rows.
  const expiredIntents = await expireAttachmentIntents();
  const clearedQueue = await db
    .delete(anonQueue)
    .where(sql`${anonQueue.joinedAt} < now() - interval '15 minutes'`)
    .returning({ userId: anonQueue.userId });

  // 6. Idempotency keys older than the 24h window (indexed now, one bounded job).
  const prunedIdempotency = await pruneIdempotencyKeys(db);

  // 7. Notification-hint retention (bounded, disposable only): published
  //    hints older than 7 days, and stale unleased pending/leased hints older
  //    than 7 days. A pending row is one coalesced "sync now" hint per
  //    recipient; it is not durable business work. Canonical messages/events,
  //    inbox projections, deletion_jobs, media cleanup and moderation rows are
  //    never touched here.
  const outboxCutoff = new Date(Date.now() - 7 * 86_400_000);
  const prunedOutboxCount = await pruneNotificationHints(db, outboxCutoff);
  const prunedOutbox = { length: prunedOutboxCount };

  // 8. Realtime fan-out retry for any pending outbox rows.
  const dispatched = await dispatchOutbox({ limit: 100 }).catch(() => ({
    claimed: 0,
    published: 0,
    failed: 0,
    adapters: 0,
  }));

  // 9. Stale distributed rate-limit buckets.
  const prunedRateBuckets = await db
    .delete(rateLimitBuckets)
    .where(sql`${rateLimitBuckets.updatedAt} < now() - interval '24 hours'`)
    .returning({ subject: rateLimitBuckets.subject });

  // 10. Mesh recovery: durable replication work sweep (bounded), security /
  //     erasure reconciliation jobs, erasure completion check and safe log
  //     retention after required target acknowledgement. No tight polling.
  const mesh = meshAppRoutingEnabled();
  const replicationSweep = mesh
    ? await sweepReplicationWork(50).catch(() => ({ partitions: [], results: [] }))
    : { partitions: [], results: [] };
  const reconciliation = mesh
    ? await runReconciliationJobs(50).catch(() => ({ processed: 0, done: 0, failed: 0 }))
    : { processed: 0, done: 0, failed: 0 };
  const erasureReconcile = mesh
    ? await reconcileAccountErasureRequests(50).catch(() => ({
        checked: 0,
        complete: 0,
        pending: 0,
      }))
    : { checked: 0, complete: 0, pending: 0 };
  const replicationPrune = mesh
    ? await pruneReplicationLog().catch(() => ({ pruned: [], skipped: [] }))
    : { pruned: [], skipped: [] };

  const pendingDeletions = await pendingDeletionCount();

  return NextResponse.json(
    {
      ok: true,
      data: {
        replicationSweep: {
          partitions: replicationSweep.partitions.length,
          caughtUp: replicationSweep.results.filter((r) => r.caughtUp).length,
        },
        reconciliation,
        erasureReconcile,
        replicationPruned: replicationPrune.pruned.reduce((n, r) => n + r.deleted, 0),
        purgedLogins: purgedLogins.length,
        purgedUsers: purgedUsers.length,
        deletions,
        expiredIntents,
        clearedQueue: clearedQueue.length,
        prunedIdempotency,
        prunedOutbox: prunedOutbox.length,
        dispatched,
        prunedRateBuckets: prunedRateBuckets.length,
        pendingDeletions,
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
