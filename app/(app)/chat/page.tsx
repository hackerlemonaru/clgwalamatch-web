import { MessageCircle } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import type { Metadata } from "next";
import { requireEligibleUser } from "@/lib/auth/session";
import { relativeTime } from "@/lib/dates";
import { getMatchesForUser } from "@/lib/social/queries";

export const metadata: Metadata = { title: "Chat" };
export const dynamic = "force-dynamic";

export default async function ChatPage() {
  const session = await requireEligibleUser();
  const matches = await getMatchesForUser(session.user.id);

  const conversations = [...matches].sort((a, b) => {
    const aTime = (a.lastMessageAt ?? a.matchedAt).getTime();
    const bTime = (b.lastMessageAt ?? b.matchedAt).getTime();
    return bTime - aTime;
  });

  const unread = matches.reduce((total, match) => total + match.unread, 0);

  return (
    <div className="pt-safe flex flex-col gap-4 px-4">
      <header className="px-1">
        <h1 className="text-xl font-bold">Chat</h1>
        <p className="text-muted text-sm">
          {unread > 0
            ? `${unread} new ${unread === 1 ? "message" : "messages"}`
            : "Your matches"}
        </p>
      </header>

      {conversations.length === 0 ? (
        <div className="border-line flex flex-col items-center gap-2 rounded-2xl border border-dashed px-6 py-14 text-center">
          <MessageCircle size={26} strokeWidth={1.5} className="text-muted" aria-hidden />
          <p className="font-semibold">No conversations yet</p>
          <p className="text-muted text-sm">
            Chat opens the moment you match. Block and report sit in every thread.
          </p>
          <Link
            href="/discover"
            className="bg-accent text-canvas mt-2 flex h-10 items-center rounded-full px-5 text-sm font-semibold"
          >
            Find your first match
          </Link>
        </div>
      ) : (
        <ul className="flex flex-col">
          {conversations.map((match) => (
            <li key={match.matchId}>
              <Link
                href={`/chat/${match.matchId}`}
                className="active:bg-surface flex items-center gap-3 rounded-2xl px-2 py-3"
              >
                <span className="relative size-14 shrink-0 overflow-hidden rounded-full bg-[var(--color-raised)]">
                  {match.photo ? (
                    <Image
                      src={match.photo}
                      alt={match.name}
                      fill
                      sizes="56px"
                      className="object-cover"
                    />
                  ) : null}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="truncate font-semibold">{match.name}</span>
                    <span className="text-disabled shrink-0 text-xs">
                      {relativeTime(match.lastMessageAt ?? match.matchedAt)}
                    </span>
                  </span>
                  <span
                    className={
                      match.unread > 0
                        ? "truncate text-sm font-medium text-[var(--color-ink)]"
                        : "text-muted truncate text-sm"
                    }
                  >
                    {match.lastMessage
                      ? `${match.lastFromMe ? "You: " : ""}${match.lastMessage}`
                      : "Say hi 👋"}
                  </span>
                </span>
                {match.unread > 0 ? (
                  <span className="bg-accent text-canvas grid size-5 place-items-center rounded-full text-[11px] font-bold">
                    {match.unread}
                  </span>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
