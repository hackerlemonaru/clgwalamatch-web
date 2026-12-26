import { withDbFeature } from "@/lib/db/metrics";
import type { Metadata } from "next";
import { getActiveAnonThread } from "@/lib/anon/queries";
import { requireEligibleUser } from "@/lib/auth/session";
import { getLikesYou, getMatchesForUser } from "@/lib/social/queries";
import { ChatList } from "./chat-list";

export const metadata: Metadata = { title: "Chat" };
export const dynamic = "force-dynamic";

export default async function ChatPage() {
  return withDbFeature("inbox", async () => {
    const session = await requireEligibleUser();
    const [matches, anonThread, likes] = await Promise.all([
      getMatchesForUser(session.user.id),
      getActiveAnonThread(session.user.id),
      getLikesYou(session.user.id),
    ]);

    const conversations = [...matches].sort((a, b) => {
      const aTime = (a.lastMessageAt ?? a.matchedAt).getTime();
      const bTime = (b.lastMessageAt ?? b.matchedAt).getTime();
      return bTime - aTime;
    });

    return (
      <ChatList
        anonThreadId={anonThread?.id ?? null}
        conversations={conversations.map((conversation) => ({
          ...conversation,
          matchedAt: conversation.matchedAt.toISOString(),
          lastMessageAt: conversation.lastMessageAt?.toISOString() ?? null,
        }))}
        likes={likes.map((like) => ({
          userId: like.userId,
          name: like.name,
          age: like.age,
          photo: like.photo,
          note: like.note,
        }))}
      />
    );
  });
}
