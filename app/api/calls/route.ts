import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { startCall, type CallKind } from "@/lib/calls/service";
import { WARM_COPY } from "@/lib/contracts/result";
import { checkLimit } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Start a voice or video call with a match.
 *
 * The response carries everything the browser needs to join the LiveKit room:
 * the websocket URL, a short-lived join token scoped to this one room and this
 * one user, and which project is carrying it. Nothing is trusted from the
 * client except the match id, the kind, and (on a retry) which project to
 * avoid.
 */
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

  if (!(await checkLimit("call", userId))) {
    return NextResponse.json(
      { ok: false, code: "RATE_LIMITED", message: WARM_COPY.RATE_LIMITED },
      { status: 429 },
    );
  }

  let body: { matchId?: unknown; kind?: unknown; avoid?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { ok: false, code: "BAD_REQUEST", message: "Couldn’t start that call." },
      { status: 400 },
    );
  }

  const matchId = typeof body.matchId === "string" ? body.matchId : "";
  const kind: CallKind = body.kind === "video" ? "video" : "voice";
  const avoid = typeof body.avoid === "string" ? body.avoid : null;

  if (!/^[0-9a-f-]{36}$/i.test(matchId)) {
    return NextResponse.json(
      { ok: false, code: "NOT_FOUND", message: WARM_COPY.NOT_FOUND },
      { status: 404 },
    );
  }

  const result = await startCall(matchId, userId, kind, avoid);
  if (!result.ok) {
    const status =
      result.code === "NOT_FOUND"
        ? 404
        : result.code === "INCOMING"
          ? 409
          : result.code === "CALLS_UNAVAILABLE"
            ? 503
            : 400;
    return NextResponse.json(result, {
      status,
      headers: { "Cache-Control": "no-store" },
    });
  }

  return NextResponse.json(
    { ok: true, data: result.call },
    { headers: { "Cache-Control": "no-store" } },
  );
}
