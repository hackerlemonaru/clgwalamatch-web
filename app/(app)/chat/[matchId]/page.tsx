import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { requireEligibleUser } from "@/lib/auth/session";
import { receiptState } from "@/lib/chatmesh/core/chat";
import { buildRealtimeClientConfig } from "@/lib/chatmesh/realtime/select";
import { getConversation, getMessages } from "@/lib/social/queries";
import { Thread } from "./thread";

export const metadata: Metadata = { title: "Chat" };
export const dynamic = "force-dynamic";

const INITIAL_PAGE = 50;

export default async function ThreadPage({
  params,
}: {
  params: Promise<{ matchId: string }>;
}) {
  const { matchId } = await params;
  const session = await requireEligibleUser();

  const partner = await getConversation(matchId, session.user.id);
  if (!partner) notFound();

  const [messages, receipts, realtime] = await Promise.all([
    getMessages(matchId, session.user.id, null, INITIAL_PAGE),
    receiptState(matchId, session.user.id, partner.userId),
    buildRealtimeClientConfig({ userId: session.user.id, conversationId: matchId }),
  ]);

  const lastSequence = messages.reduce(
    (max, message) => Math.max(max, message.sequence),
    0,
  );

  /**
   * No markRead during render. Opening a page (or a server prefetch) must not
   * mark messages seen; the client sends a seen watermark only after the thread
   * is visible, focused and the messages are actually rendered.
   */
  return (
    <Thread
      matchId={matchId}
      meId={session.user.id}
      partner={{
        userId: partner.userId,
        name: partner.name,
        age: partner.age,
        photo: partner.photo,
        collegeName: partner.collegeName,
        branch: partner.branch,
        year: partner.year,
      }}
      initialMessages={messages.map((message) => ({
        ...message,
        createdAt: message.createdAt.toISOString(),
        readAt: message.readAt ? message.readAt.toISOString() : null,
        editedAt: message.editedAt ? message.editedAt.toISOString() : null,
        deletedAt: message.deletedAt ? message.deletedAt.toISOString() : null,
      }))}
      initialReceipts={receipts}
      initialCursor={lastSequence}
      initialMuted={partner.muted}
      realtime={realtime}
    />
  );
}
