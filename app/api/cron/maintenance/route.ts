import { NextResponse } from "next/server";
import { and, eq, lte, sql } from "drizzle-orm";
import { LOGIN_EVENT_TTL_DAYS } from "@/lib/safety/login-events";
import { sweepCalls } from "@/lib/calls/service";
import { getDb } from "@/lib/db";
import { anonQueue, loginEvents, outboxEvents, users } from "@/lib/db/schema";
import { pruneIdempotencyKeys } from "@/lib/idempotency";
import {
  expireAttachmentIntents,
  pendingDeletionCount,
  processDeletionJobs,
} from "@/lib/media/cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The scheduled maintenance job: retention, cleanup and durable queues.
 * Called once a day by the Vercel cron (or a laptop timer) with
 * `Authorization: Bearer $CRON_SECRET`. Idempotent; returns counts only.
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

  // 7. Outbox retention: published rows older than 7 days; pending rows untouched.
  const prunedOutbox = await db
    .delete(outboxEvents)
    .where(
      and(
        eq(outboxEvents.status, "published"),
        lte(outboxEvents.publishedAt, new Date(Date.now() - 7 * 86_400_000)),
      ),
    )
    .returning({ id: outboxEvents.id });

  const pendingDeletions = await pendingDeletionCount();

  return NextResponse.json(
    {
      ok: true,
      data: {
        purgedLogins: purgedLogins.length,
        purgedUsers: purgedUsers.length,
        deletions,
        expiredIntents,
        clearedQueue: clearedQueue.length,
        prunedIdempotency,
        prunedOutbox: prunedOutbox.length,
        pendingDeletions,
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
