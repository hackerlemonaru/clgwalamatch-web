"use client";

import { motion } from "framer-motion";
import {
  BellOff,
  Camera,
  ChevronRight,
  MessageCircle,
  Mic,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useMemo, useState } from "react";
import { MatchesSection, type LikeTile } from "./matches-section";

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

function firstName(name: string) {
  return name.split(" ")[0] ?? name;
}

export function ChatList({
  conversations,
  anonThreadId,
  likes,
}: {
  conversations: Conversation[];
  anonThreadId: string | null;
  likes: LikeTile[];
}) {
  const [query, setQuery] = useState("");
  const [onlyUnread, setOnlyUnread] = useState(false);

  const unread = conversations.reduce((total, item) => total + item.unread, 0);

  // Matches nobody has spoken in yet: the Tinder-style row of faces at the top.
  const fresh = useMemo(
    () => conversations.filter((conversation) => !conversation.lastMessage).slice(0, 12),
    [conversations],
  );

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
    <div className="pt-safe flex flex-col gap-5 px-4">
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

      {/* Anonymous chat: one loud door, then the normal inbox below it. */}
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3 }}
      >
        <Link
          href={anonThreadId ? `/anon/${anonThreadId}` : "/anon"}
          className="tap aurora relative flex items-center gap-3.5 overflow-hidden rounded-[24px] border border-white/10 p-4"
        >
          <span
            aria-hidden
            className="absolute -top-10 -right-6 size-32 rounded-full bg-[rgba(255,77,109,0.35)] blur-2xl"
          />
          <span className="glass-strong relative grid size-12 shrink-0 place-items-center rounded-2xl border border-white/15 text-[22px]">
            🎭
          </span>
          <span className="relative min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="text-[10px] font-bold tracking-[0.14em] text-[var(--color-accent-soft)] uppercase">
                Anonymous
              </span>
              <span className="rounded-full bg-white/12 px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-white/80 uppercase">
                {anonThreadId ? "Active" : "New"}
              </span>
            </span>
            <span className="mt-1 block text-[14.5px] leading-tight font-extrabold text-white">
              {anonThreadId ? "Your mystery chat is open" : "Talk to a random student"}
            </span>
            <span className="mt-1 block text-[11.5px] leading-snug text-white/60">
              No names, no photos. Ends when either of you leaves.
            </span>
          </span>
          <span className="accent-gradient text-canvas relative grid size-9 shrink-0 place-items-center rounded-full">
            {anonThreadId ? (
              <ChevronRight size={17} aria-hidden />
            ) : (
              <Sparkles size={16} aria-hidden />
            )}
          </span>
        </Link>
      </motion.div>

      {/* The old Matches tab lives here now, collapsed so the inbox still
          opens on conversations. */}
      <MatchesSection
        matches={conversations.map((conversation) => ({
          matchId: conversation.matchId,
          name: conversation.name,
          age: conversation.age,
          photo: conversation.photo,
          lastMessage: conversation.lastMessage,
          unread: conversation.unread,
          matchedAt: conversation.matchedAt,
          lastMessageAt: conversation.lastMessageAt,
        }))}
        likes={likes}
      />

      {fresh.length > 0 ? (
        <section className="flex flex-col gap-2.5">
          <div className="flex items-baseline justify-between px-1">
            <h2 className="text-muted text-[11px] font-bold tracking-[0.14em] uppercase">
              New matches · {fresh.length}
            </h2>
            <span className="text-disabled text-[10.5px] font-medium">Say hi first</span>
          </div>
          <ul className="no-scrollbar -mx-4 flex snap-x gap-3.5 overflow-x-auto px-4 pb-1">
            {fresh.map((conversation, index) => (
              <motion.li
                key={conversation.matchId}
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{
                  delay: index * 0.04,
                  type: "spring",
                  stiffness: 320,
                  damping: 26,
                }}
                className="w-[68px] shrink-0 snap-start"
              >
                <Link
                  href={`/chat/${conversation.matchId}`}
                  className="tap block text-center"
                >
                  <span className="relative mx-auto grid size-[62px] place-items-center rounded-full p-[2px] [background:conic-gradient(from_140deg,#ff4d6d,#ffb36b,#a060ff,#ff4d6d)]">
                    <span className="relative size-full overflow-hidden rounded-full border-2 border-[var(--color-canvas)] bg-[var(--color-raised)]">
                      {conversation.photo ? (
                        <Image
                          src={conversation.photo}
                          alt={conversation.name}
                          fill
                          sizes="62px"
                          className="object-cover"
                        />
                      ) : (
                        <span className="grid size-full place-items-center text-[15px] font-bold text-white/70">
                          {firstName(conversation.name).slice(0, 1)}
                        </span>
                      )}
                    </span>
                    {conversation.unread > 0 ? (
                      <span className="bg-accent text-canvas absolute -top-0.5 -right-0.5 grid size-4 place-items-center rounded-full text-[9px] font-extrabold ring-2 ring-[var(--color-canvas)]">
                        {conversation.unread}
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-1.5 block truncate text-[11.5px] font-bold">
                    {firstName(conversation.name)}
                  </span>
                  <span className="text-disabled block text-[9.5px] font-medium">
                    {stamp(conversation.matchedAt)}
                  </span>
                </Link>
              </motion.li>
            ))}
          </ul>
        </section>
      ) : null}

      {conversations.length === 0 ? (
        <div className="card flex flex-col items-center gap-2 px-6 py-14 text-center">
          <MessageCircle size={26} strokeWidth={1.5} className="text-muted" aria-hidden />
          <p className="font-bold">No conversations yet</p>
          <p className="text-muted text-[13px]">
            Chat opens the moment you match. Block and report sit in every thread.
          </p>
          <div className="mt-3 flex flex-col gap-2 self-stretch">
            <Link
              href="/discover"
              className="accent-gradient text-canvas tap flex h-11 items-center justify-center rounded-full px-5 text-[13px] font-bold"
            >
              Find your first match
            </Link>
            <Link
              href="/anon"
              className="tap flex h-11 items-center justify-center rounded-full border border-white/10 bg-white/5 text-[13px] font-bold"
            >
              Or go anonymous first
            </Link>
          </div>
        </div>
      ) : visible.length === 0 ? (
        <p className="text-muted px-2 py-10 text-center text-[13px]">
          Nothing matches “{query || "unread"}”.
        </p>
      ) : (
        <section className="flex flex-col gap-2">
          <h2 className="text-muted px-1 text-[11px] font-bold tracking-[0.14em] uppercase">
            Messages
          </h2>
          <ul className="flex flex-col">
            {visible.map((conversation, index) => {
              const waiting = !conversation.lastMessage;
              return (
                <motion.li
                  key={conversation.matchId}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: Math.min(index, 8) * 0.025, duration: 0.24 }}
                  className="border-b border-white/5 last:border-b-0"
                >
                  <Link
                    href={`/chat/${conversation.matchId}`}
                    className="tap flex items-center gap-3 py-3"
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
                      ) : (
                        <span className="grid size-full place-items-center text-[16px] font-bold text-white/70">
                          {firstName(conversation.name).slice(0, 1)}
                        </span>
                      )}
                      {conversation.unread > 0 ? (
                        <span className="absolute inset-0 rounded-[18px] ring-2 ring-[var(--color-accent)] ring-inset" />
                      ) : null}
                    </span>

                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-[14.5px] font-bold">
                          {firstName(conversation.name)}
                          <span className="text-muted font-medium">
                            , {conversation.age}
                          </span>
                        </span>
                        <span className="text-disabled shrink-0 text-[10px] font-semibold">
                          {stamp(conversation.lastMessageAt ?? conversation.matchedAt)}
                        </span>
                      </span>
                      <span className="mt-0.5 flex items-center gap-1.5">
                        <span
                          className={
                            conversation.unread > 0 || waiting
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
                        ) : waiting ? (
                          <span className="text-accent bg-accent/12 ml-auto shrink-0 rounded-full px-2 py-0.5 text-[9px] font-bold">
                            New
                          </span>
                        ) : null}
                      </span>
                    </span>
                  </Link>
                </motion.li>
              );
            })}
          </ul>
        </section>
      )}

      <p className="text-disabled flex items-center justify-center gap-1.5 px-4 pb-1 text-center text-[10.5px]">
        <ShieldCheck size={11} aria-hidden /> Only verified students can message you.
      </p>
    </div>
  );
}
