"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";

type Conversation = {
  matchId: string;
  name: string;
  age: number;
  photo: string | null;
  lastMessage: string | null;
  unread: number;
};

/**
 * WhatsApp-Web-style list beside the open thread. Hidden below xl, so the
 * phone keeps its one-screen flow exactly as it was.
 */
export function ChatRail({
  conversations,
  anonThreadId,
}: {
  conversations: Conversation[];
  anonThreadId: string | null;
}) {
  const pathname = usePathname();

  return (
    <aside className="hidden w-[308px] shrink-0 flex-col border-r border-[var(--color-line)] xl:flex">
      <div className="flex items-center justify-between px-4 pt-5 pb-3">
        <h2 className="text-[17px] font-extrabold">Chat</h2>
        <Link
          href={anonThreadId ? `/anon/${anonThreadId}` : "/anon"}
          className="rounded-full border border-[var(--color-line)] px-2.5 py-1 text-[10.5px] font-bold text-[var(--color-muted)]"
        >
          Anonymous
        </Link>
      </div>
      <ul className="flex-1 overflow-y-auto px-2 pb-4">
        {conversations.length === 0 ? (
          <li className="px-3 py-8 text-center text-[12px] text-[var(--color-muted)]">
            No conversations yet.
          </li>
        ) : (
          conversations.map((conversation) => {
            const active = pathname === `/chat/${conversation.matchId}`;
            return (
              <li key={conversation.matchId}>
                <Link
                  href={`/chat/${conversation.matchId}`}
                  aria-current={active ? "page" : undefined}
                  className={[
                    "flex items-center gap-2.5 rounded-xl px-2 py-2",
                    active
                      ? "bg-[var(--color-raised)]"
                      : "hover:bg-[var(--color-surface)]",
                  ].join(" ")}
                >
                  <span className="relative size-10 shrink-0 overflow-hidden rounded-full bg-[var(--color-raised)]">
                    {conversation.photo ? (
                      <Image
                        src={conversation.photo}
                        alt=""
                        fill
                        sizes="40px"
                        className="object-cover"
                      />
                    ) : (
                      <span className="grid size-full place-items-center text-[13px] font-bold text-[var(--color-muted)]">
                        {conversation.name.slice(0, 1)}
                      </span>
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-[12.5px] font-bold">
                        {conversation.name}
                      </span>
                      {conversation.unread > 0 ? (
                        <span className="grid size-4 shrink-0 place-items-center rounded-full bg-[var(--color-accent)] text-[9px] font-extrabold text-[var(--color-canvas)]">
                          {conversation.unread}
                        </span>
                      ) : null}
                    </span>
                    <span className="block truncate text-[11px] text-[var(--color-muted)]">
                      {conversation.lastMessage ?? "You matched — say hi 👋"}
                    </span>
                  </span>
                </Link>
              </li>
            );
          })
        )}
      </ul>
    </aside>
  );
}
