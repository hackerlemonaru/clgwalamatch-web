import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { pendingCall } from "@/lib/calls/service";
import { WARM_COPY } from "@/lib/contracts/result";
import { checkLimit } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The app-wide ringer. Polled from the signed-in shell so a call reaches the
 * callee wherever they are in the product, not only inside that one chat.
 */
export async function GET() {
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
  if (!(await checkLimit("poll", userId))) {
    return NextResponse.json(
      { ok: false, code: "RATE_LIMITED", message: WARM_COPY.RATE_LIMITED },
      { status: 429 },
    );
  }

  const call = await pendingCall(userId);
  return NextResponse.json(
    { ok: true, data: { call } },
    { headers: { "Cache-Control": "no-store" } },
  );
}
