import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { anonIdentity, anonTopic } from "@/lib/anon/meta";
import { getAnonThread } from "@/lib/anon/queries";
import { requireEligibleUser } from "@/lib/auth/session";
import { AnonRoom } from "./anon-room";

export const metadata: Metadata = { title: "Anonymous chat" };
export const dynamic = "force-dynamic";

export default async function AnonRoomPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const session = await requireEligibleUser();
  const found = await getAnonThread(id, session.user.id);
  if (!found) notFound();

  const me = anonIdentity(found.thread.id, session.user.id);
  const them = anonIdentity(found.thread.id, found.thread.partnerId);

  return (
    <AnonRoom
      threadId={found.thread.id}
      meId={session.user.id}
      meName={me.name}
      partnerMask={{ name: them.name, hue: them.hue, emoji: them.emoji }}
      topicLabel={anonTopic(found.thread.topic).label}
      topicEmoji={anonTopic(found.thread.topic).emoji}
      opener={anonTopic(found.thread.topic).opener}
      initialStatus={found.thread.status}
      initialEndedByMe={found.thread.endedByMe}
      initialMessages={found.messages.map((message) => ({
        ...message,
        createdAt: message.createdAt.toISOString(),
      }))}
    />
  );
}
