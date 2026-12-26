import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { answerCall, readCall } from "@/lib/calls/service";
import { WARM_COPY } from "@/lib/contracts/result";
import { checkLimit } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Poll one call. The client uses this for the ring/answered state and, while
 * the call is live, to pick up a new token when the project carrying it had to
 * change. A move to the other LiveKit project arrives here as a different
 * `url`, which is the browser's cue to reconnect.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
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

  const { id } = await context.params;
  const call = await readCall(id, userId);
  if (!call) {
    return NextResponse.json(
      { ok: false, code: "NOT_FOUND", message: WARM_COPY.NOT_FOUND },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  return NextResponse.json(
    { ok: true, data: call },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/** accept | decline | end. The callee answers; either side can hang up. */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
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

  let body: { action?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { ok: false, code: "BAD_REQUEST", message: "Unknown call action." },
      { status: 400 },
    );
  }

  const action = body.action;
  if (action !== "accept" && action !== "decline" && action !== "end") {
    return NextResponse.json(
      { ok: false, code: "BAD_REQUEST", message: "Unknown call action." },
      { status: 400 },
    );
  }

  // Every other mutating endpoint is bucketed; answering was not, so a script
  // could hammer accept/end at will. 40/hour is far above any real thumb.
  if (!(await checkLimit("call", userId))) {
    return NextResponse.json(
      { ok: false, code: "RATE_LIMITED", message: WARM_COPY.RATE_LIMITED },
      { status: 429, headers: { "Cache-Control": "no-store" } },
    );
  }

  const { id } = await context.params;
  const result = await answerCall(id, userId, action);
  if (!result.ok) {
    return NextResponse.json(
      {
        ok: false,
        code: "NOT_ALLOWED",
        message: "That call already changed.",
        data: { status: result.status ?? null },
      },
      { status: 409, headers: { "Cache-Control": "no-store" } },
    );
  }

  // Answering hands back the join details in one round trip, so the callee
  // does not have to poll again before it can hear the caller.
  if (action === "accept") {
    const call = await readCall(id, userId);
    return NextResponse.json(
      { ok: true, data: call },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  return NextResponse.json(
    { ok: true, data: { status: result.status ?? null } },
    { headers: { "Cache-Control": "no-store" } },
  );
}
