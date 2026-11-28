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

  // Both reads are independent; running them together removes one full
  // round trip from every thread open (the "sent message takes ages" case).
  const [partner, messages] = await Promise.all([
    getConversation(matchId, session.user.id),
    getMessages(matchId, session.user.id),
  ]);

  if (!partner) notFound();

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
        editedAt: message.editedAt ? message.editedAt.toISOString() : null,
        deletedAt: message.deletedAt ? message.deletedAt.toISOString() : null,
      }))}
      initialReadAt={partner.partnerReadAt ? partner.partnerReadAt.toISOString() : null}
      initialMuted={partner.muted}
    />
  );
}
