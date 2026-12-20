import { NextResponse } from "next/server";
import { getAnonMessages } from "@/lib/anon/queries";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { checkLimit } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Anonymous chat poll. Only ever returns bodies and sender ids; the client
 * compares sender ids to its own id and never learns who the other student is.
 */
export async function GET(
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

  // A poll loop is a client that can also be a script; cap the rate per user.
  if (!(await checkLimit("poll", userId))) {
    return NextResponse.json(
      { ok: false, code: "RATE_LIMITED", message: WARM_COPY.RATE_LIMITED },
      { status: 429 },
    );
  }

  const { id } = await context.params;
  const search = new URL(request.url).searchParams;
  const since = search.get("since");
  const afterId = search.get("afterId");
  const found = await getAnonMessages(id, userId, since, afterId);

  if (!found) {
    return NextResponse.json(
      { ok: false, code: "NOT_FOUND", message: WARM_COPY.NOT_FOUND },
      { status: 404 },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      data: {
        status: found.status,
        messages: found.messages.map((message) => ({
          ...message,
          createdAt: message.createdAt.toISOString(),
        })),
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
