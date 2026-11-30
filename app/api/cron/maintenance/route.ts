import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { LOGIN_EVENT_TTL_DAYS } from "@/lib/safety/login-events";
import { sweepCalls } from "@/lib/calls/service";
import { getDb } from "@/lib/db";
import { loginEvents, users } from "@/lib/db/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The retention job the privacy policy promises.
 *
 * The policy says the sign-in log is deleted 90 days after it is written and
 * that a deleted account is purged; until now both were a documented `psql`
 * command in DEPLOY.md that no scheduler ever ran. Vercel cron calls this once
 * a day (see vercel.json) with `Authorization: Bearer $CRON_SECRET`.
 *
 * Nothing here is a user request: no session, no cookie, no body. The only
 * accepted caller is the scheduler, and the answer is counts, never rows.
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
  //    Sessions, accounts and profile rows cascade off users.
  const purgedUsers = await db
    .delete(users)
    .where(
      sql`${users.deletedAt} is not null and ${users.deletedAt} < now() - (${LOGIN_EVENT_TTL_DAYS} * interval '1 day')`,
    )
    .returning({ id: users.id });

  // 3. Calls: no real call lasts three hours. Close ghosts so the partial
  //    unique index never blocks a fresh ring.
  await sweepCalls();

  return NextResponse.json(
    {
      ok: true,
      data: {
        purgedLogins: purgedLogins.length,
        purgedUsers: purgedUsers.length,
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
