"use client";

import { motion } from "framer-motion";
import { BellOff, Camera, MessageCircle, Mic, Search, X } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useMemo, useState } from "react";

type Conversation = {
  matchId: string;
  userId: string;
  name: string;
  age: number;
  photo: string | null;
  lastMessage: string | null;
  lastMessageAt: string | null;
  lastFromMe: boolean;
  lastKind: string | null;
  muted: boolean;
  unread: number;
  matchedAt: string;
};

/** Relative time computed on the client so it never goes stale in a cache. */
function stamp(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return date.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

export function ChatList({ conversations }: { conversations: Conversation[] }) {
  const [query, setQuery] = useState("");
  const [onlyUnread, setOnlyUnread] = useState(false);

  const unread = conversations.reduce((total, item) => total + item.unread, 0);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return conversations.filter((conversation) => {
      if (onlyUnread && conversation.unread === 0) return false;
      if (!needle) return true;
      return (
        conversation.name.toLowerCase().includes(needle) ||
        (conversation.lastMessage ?? "").toLowerCase().includes(needle)
      );
    });
  }, [conversations, onlyUnread, query]);

  return (
    <div className="pt-safe flex flex-col gap-4 px-4">
      <header className="flex flex-col gap-3 px-1">
        <div className="flex items-end justify-between">
          <div>
            <p className="text-accent text-[10px] font-bold tracking-[0.16em] uppercase">
              {unread > 0 ? `${unread} new` : "All caught up"}
            </p>
            <h1 className="text-2xl">Chat</h1>
          </div>
          <button
            type="button"
            onClick={() => setOnlyUnread((value) => !value)}
            aria-pressed={onlyUnread}
            className={[
              "tap h-8 rounded-full px-3 text-[11px] font-bold",
              onlyUnread
                ? "bg-ink text-canvas"
                : "border border-white/10 bg-white/5 text-[var(--color-muted)]",
            ].join(" ")}
          >
            Unread
          </button>
        </div>

        <label className="flex h-11 items-center gap-2 rounded-full border border-white/8 bg-white/5 px-4">
          <Search size={15} className="text-muted shrink-0" aria-hidden />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search matches and messages"
            className="min-w-0 flex-1 bg-transparent text-[13px] placeholder:text-[var(--color-disabled)] focus:outline-none"
            aria-label="Search conversations"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="text-muted"
            >
              <X size={14} aria-hidden />
            </button>
          ) : null}
        </label>
      </header>

      {conversations.length === 0 ? (
        <div className="card flex flex-col items-center gap-2 px-6 py-14 text-center">
          <MessageCircle size={26} strokeWidth={1.5} className="text-muted" aria-hidden />
          <p className="font-bold">No conversations yet</p>
          <p className="text-muted text-[13px]">
            Chat opens the moment you match. Block and report sit in every thread.
          </p>
          <Link
            href="/discover"
            className="accent-gradient text-canvas tap mt-3 flex h-11 items-center rounded-full px-5 text-[13px] font-bold"
          >
            Find your first match
          </Link>
        </div>
      ) : visible.length === 0 ? (
        <p className="text-muted px-2 py-10 text-center text-[13px]">
          Nothing matches “{query || "unread"}”.
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {visible.map((conversation, index) => (
            <motion.li
              key={conversation.matchId}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: Math.min(index, 8) * 0.025, duration: 0.24 }}
            >
              <Link
                href={`/chat/${conversation.matchId}`}
                className="tap flex items-center gap-3 rounded-[20px] border border-transparent px-2 py-2.5 active:border-white/8 active:bg-white/4"
              >
                <span className="relative size-[54px] shrink-0 overflow-hidden rounded-[18px] bg-[var(--color-raised)]">
                  {conversation.photo ? (
                    <Image
                      src={conversation.photo}
                      alt={conversation.name}
                      fill
                      sizes="54px"
                      className="object-cover"
                    />
                  ) : null}
                  {conversation.unread > 0 ? (
                    <span className="bg-accent absolute inset-0 ring-2 ring-[var(--color-accent)] ring-inset" />
                  ) : null}
                </span>

                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-[14px] font-bold">
                      {conversation.name}
                    </span>
                    <span className="text-disabled shrink-0 text-[10px] font-semibold">
                      {stamp(conversation.lastMessageAt ?? conversation.matchedAt)}
                    </span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5">
                    <span
                      className={
                        conversation.unread > 0 || !conversation.lastMessage
                          ? "flex min-w-0 items-center gap-1 truncate text-[12.5px] font-semibold text-[var(--color-ink)]"
                          : "text-muted flex min-w-0 items-center gap-1 truncate text-[12.5px]"
                      }
                    >
                      {conversation.lastKind === "image" ? (
                        <Camera size={11} className="shrink-0" aria-hidden />
                      ) : conversation.lastKind === "audio" ? (
                        <Mic size={11} className="shrink-0" aria-hidden />
                      ) : null}
                      <span className="truncate">
                        {conversation.lastKind === "image"
                          ? `${conversation.lastFromMe ? "You: " : ""}Photo`
                          : conversation.lastKind === "audio"
                            ? `${conversation.lastFromMe ? "You: " : ""}Voice note`
                            : conversation.lastMessage
                              ? `${conversation.lastFromMe ? "You: " : ""}${conversation.lastMessage}`
                              : "You matched — say hi 👋"}
                      </span>
                    </span>
                    {conversation.muted ? (
                      <BellOff
                        size={11}
                        className="text-disabled shrink-0"
                        aria-label="Muted"
                      />
                    ) : null}
                    {conversation.unread > 0 ? (
                      <span className="bg-accent text-canvas ml-auto grid size-[18px] shrink-0 place-items-center rounded-full text-[9px] font-extrabold">
                        {conversation.unread}
                      </span>
                    ) : null}
                  </span>
                </span>
              </Link>
            </motion.li>
          ))}
        </ul>
      )}
    </div>
  );
}
