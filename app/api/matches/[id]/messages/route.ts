import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { WARM_COPY } from "@/lib/contracts/result";
import { withConversationRead } from "@/lib/chatmesh/dbmesh/app-router";
import { messages } from "@/lib/db/schema";
import { checkLimit } from "@/lib/ratelimit";
import { getConversation, getMessages } from "@/lib/social/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Chat v1 poll endpoint, kept for old clients during the expand/canary window.
 * New clients use `/api/chatmesh/sync` + `/api/chatmesh/messages`.
 *
 * Fixed here: reads go through the sequence-ordered bounded query (no skipped
 * same-timestamp rows) and the partner read watermark comes from the inbox
 * projection instead of a separate max(read_at) scan.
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

  if (!(await checkLimit("poll", userId))) {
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

  const url = new URL(request.url);
  const since = url.searchParams.get("since");
  const rows = await getMessages(id, userId, since, 200);

  // partnerReadAt for the old UI: the legacy per-message read_at column is
  // still updated when the read watermark advances.
  const partnerRead = await withConversationRead(id, async (db) => {
    const [row] = await db
      .select({ readAt: sql<Date | null>`max(${messages.readAt})` })
      .from(messages)
      .where(
        and(
          eq(messages.matchId, id),
          eq(messages.sender, userId),
          sql`${messages.readAt} is not null`,
        ),
      );
    return row ?? null;
  });

  return NextResponse.json(
    {
      ok: true,
      data: {
        messages: rows.map((message) => ({
          ...message,
          createdAt: message.createdAt.toISOString(),
          editedAt: message.editedAt ? message.editedAt.toISOString() : null,
          deletedAt: message.deletedAt ? message.deletedAt.toISOString() : null,
          readAt: message.readAt ? message.readAt.toISOString() : null,
        })),
        partnerReadAt: partnerRead?.readAt
          ? new Date(partnerRead.readAt).toISOString()
          : null,
        partnerReadSequence: conversation.partnerReadSequence,
        muted: conversation.muted,
      },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
