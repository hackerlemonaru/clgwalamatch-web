import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { clientIp } from "@/lib/http/client-ip";
import { checkLimit } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
});

/**
 * Tiny polling endpoint for the "check your inbox" screen: it reports only
 * whether the address has confirmed its email yet. Unknown addresses and
 * malformed input answer `verified: false` — never an error that would tell a
 * stranger whether an account exists.
 */
export async function POST(request: Request) {
  const ip = clientIp(request);
  const headers = { "Cache-Control": "no-store" };

  if (!(await checkLimit("poll", `verify-status:${ip}`))) {
    return NextResponse.json(
      { ok: false, code: "RATE_LIMITED" },
      { status: 429, headers },
    );
  }

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ ok: true, data: { verified: false } }, { headers });
  }

  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ ok: true, data: { verified: false } }, { headers });
  }

  try {
    const [row] = await getDb()
      .select({ emailVerified: users.emailVerified })
      .from(users)
      .where(sql`lower(${users.email}) = ${parsed.data.email}`)
      .limit(1);
    return NextResponse.json(
      { ok: true, data: { verified: Boolean(row?.emailVerified) } },
      { headers },
    );
  } catch {
    return NextResponse.json(
      { ok: false, code: "UNAVAILABLE" },
      { status: 503, headers },
    );
  }
}
