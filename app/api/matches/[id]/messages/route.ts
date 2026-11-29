import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { checkLimit } from "@/lib/ratelimit";
import { getConversation, getMessages } from "@/lib/social/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Chat v1 poll endpoint. The client asks every 2s for messages newer than the
 * last one it holds; `since` keeps the payload tiny on a slow connection.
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

  if (!checkLimit("poll", userId)) {
    return NextResponse.json(
      { ok: false, code: "RATE_LIMITED", message: WARM_COPY.RATE_LIMITED },
      { status: 429 },
    );
  }

  const { id } = await context.params;
  const conversation = await getConversation(id, userId);
  if (!conversation) {
    return NextResponse.json(
      { ok: false, code: "NOT_FOUND", message: WARM_COPY.NOT_FOUND },
      { status: 404 },
    );
  }

  const since = new URL(request.url).searchParams.get("since");
  const messages = await getMessages(id, userId, since);

  return NextResponse.json(
    {
      ok: true,
      data: {
        messages: messages.map((message) => ({
          ...message,
          createdAt: message.createdAt.toISOString(),
          editedAt: message.editedAt ? message.editedAt.toISOString() : null,
          deletedAt: message.deletedAt ? message.deletedAt.toISOString() : null,
          readAt: message.readAt ? message.readAt.toISOString() : null,
        })),
        // Lets the sender light up the second tick without another request.
        partnerReadAt: conversation.partnerReadAt
          ? conversation.partnerReadAt.toISOString()
          : null,
        muted: conversation.muted,
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
