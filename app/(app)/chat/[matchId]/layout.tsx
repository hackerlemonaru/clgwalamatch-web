import { getActiveAnonThread } from "@/lib/anon/queries";
import { requireEligibleUser } from "@/lib/auth/session";
import { getMatchesForUser } from "@/lib/social/queries";
import { ChatRail } from "./chat-rail";

export const dynamic = "force-dynamic";

/**
 * Desktop two-pane chat. The rail is CSS-hidden below xl, so the phone still
 * gets the same full-screen thread it had before.
 */
export default async function ChatThreadLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireEligibleUser();
  const [matches, anonThread] = await Promise.all([
    getMatchesForUser(session.user.id),
    getActiveAnonThread(session.user.id),
  ]);

  const conversations = [...matches]
    .sort((a, b) => {
      const aTime = (a.lastMessageAt ?? a.matchedAt).getTime();
      const bTime = (b.lastMessageAt ?? b.matchedAt).getTime();
      return bTime - aTime;
    })
    .map((conversation) => ({
      matchId: conversation.matchId,
      name: conversation.name,
      age: conversation.age,
      photo: conversation.photo,
      lastMessage: conversation.lastMessage,
      unread: conversation.unread,
    }));

  return (
    <div className="flex min-h-0 flex-1">
      <ChatRail conversations={conversations} anonThreadId={anonThread?.id ?? null} />
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
