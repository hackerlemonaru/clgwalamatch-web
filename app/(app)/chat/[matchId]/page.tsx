import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { requireEligibleUser } from "@/lib/auth/session";
import { getConversation, getMessages, markRead } from "@/lib/social/queries";
import { Thread } from "./thread";

export const metadata: Metadata = { title: "Chat" };
export const dynamic = "force-dynamic";

export default async function ThreadPage({
  params,
}: {
  params: Promise<{ matchId: string }>;
}) {
  const { matchId } = await params;
  const session = await requireEligibleUser();

  const partner = await getConversation(matchId, session.user.id);
  if (!partner) notFound();

  const messages = await getMessages(matchId, session.user.id);
  await markRead(matchId, session.user.id);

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
      }))}
    />
  );
}
