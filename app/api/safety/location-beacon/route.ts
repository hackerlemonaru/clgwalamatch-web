import { NextResponse } from "next/server";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { getSession } from "@/lib/auth/session";
import { WARM_COPY } from "@/lib/contracts/result";
import { checkLimit } from "@/lib/ratelimit";
import { completeLoginLocation } from "@/lib/safety/login-events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One GPS fix, taken at sign-in, attached to the caller's own newest sign-in
 * event. The client fires this at most once per session (sessionStorage flag).
 *
 * Hard rules encoded here:
 *  - POST only,
 *  - the caller must be signed in and 18+,
 *  - an id, a userId or a sessionId is never accepted from the body: the row is
 *    found from the caller's own session, so this cannot move anyone else's pin,
 *  - rate limited, because a beacon is a once-per-sign-in thing.
 */
const bodySchema = z.object({
  lat: z.number().gte(-90).lte(90),
  lng: z.number().gte(-180).lte(180),
  accuracy: z.number().gte(0).lte(100_000).nullable().optional(),
});

export async function POST(request: Request) {
  const userId = await requireVerifiedUserId();
  if (!userId) {
    return NextResponse.json(
      {
        ok: false,
        code: "AUTH_UNAUTHENTICATED",
        message: WARM_COPY.AUTH_UNAUTHENTICATED,
      },
      { status: 401 },
    );
  }

  if (!(await checkLimit("loginBeacon", userId))) {
    return NextResponse.json(
      { ok: false, code: "RATE_LIMITED", message: WARM_COPY.RATE_LIMITED },
      { status: 429 },
    );
  }

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, code: "VALIDATION_FAILED", message: WARM_COPY.VALIDATION_FAILED },
      { status: 400 },
    );
  }

  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, code: "VALIDATION_FAILED", message: WARM_COPY.VALIDATION_FAILED },
      { status: 400 },
    );
  }

  const session = await getSession();
  const updated = await completeLoginLocation({
    userId,
    sessionId: session?.session?.id ?? null,
    lat: parsed.data.lat,
    lng: parsed.data.lng,
    accuracy: parsed.data.accuracy ?? null,
  });

  return NextResponse.json(
    { ok: true, data: { updated } },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/** Nothing to read here; a GET is not a beacon. */
export async function GET() {
  return NextResponse.json({ ok: false, code: "NOT_FOUND" }, { status: 405 });
}
