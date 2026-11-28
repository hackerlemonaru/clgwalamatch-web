"use client";

import { AnimatePresence, motion } from "framer-motion";
import { ChevronDown, Heart, Sparkles } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { LikeBackButton } from "@/components/app/like-back-button";

export type MatchTile = {
  matchId: string;
  name: string;
  age: number;
  photo: string | null;
  lastMessage: string | null;
  unread: number;
  matchedAt: string;
  /** ISO timestamp of the last message, or null when nobody has spoken. */
  lastMessageAt: string | null;
};

export type LikeTile = {
  userId: string;
  name: string;
  age: number;
  photo: string | null;
  note: string | null;
};

function firstName(name: string) {
  return name.split(" ")[0] ?? name;
}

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

/**
 * The old Matches tab, folded into Chat. Collapsed by default so the inbox
 * still opens on conversations; one tap reveals the same photo grid and the
 * "they liked you" strip that used to live on /matches.
 */
export function MatchesSection({
  matches,
  likes,
}: {
  matches: MatchTile[];
  likes: LikeTile[];
}) {
  const [open, setOpen] = useState(false);

  return (
    <section className="overflow-hidden rounded-[22px] border border-white/[0.08] bg-[var(--color-surface)]">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="tap flex w-full items-center gap-3 px-4 py-3.5 text-left"
      >
        <span className="border-accent/25 bg-accent/12 text-accent grid size-9 shrink-0 place-items-center rounded-full border">
          <Heart size={15} aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13.5px] font-bold">
            Your matches ({matches.length})
          </span>
          <span className="text-muted block text-[11px]">
            {matches.length === 0
              ? "Mutual likes land here."
              : open
                ? "Everyone who said yes back."
                : "See all"}
          </span>
        </span>
        <motion.span
          animate={{ rotate: open ? 180 : 0 }}
          transition={{ type: "spring", stiffness: 460, damping: 30 }}
          className="text-muted shrink-0"
        >
          <ChevronDown size={16} aria-hidden />
        </motion.span>
      </button>

      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ type: "spring", stiffness: 380, damping: 36 }}
            className="overflow-hidden"
          >
            <div className="flex flex-col gap-4 px-3 pb-4">
              {likes.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <h3 className="text-muted flex items-center gap-1.5 px-1 text-[10.5px] font-bold tracking-[0.12em] uppercase">
                    <Sparkles size={11} className="text-accent" aria-hidden /> They liked
                    you · {likes.length}
                  </h3>
                  <ul className="no-scrollbar -mx-3 flex snap-x gap-2.5 overflow-x-auto px-3 pb-1">
                    {likes.map((like) => (
                      <li key={like.userId} className="w-[43%] shrink-0 snap-start">
                        <div className="relative overflow-hidden rounded-[18px] border border-white/8 bg-[var(--color-raised)]">
                          <div className="relative aspect-[4/5]">
                            {like.photo ? (
                              <Image
                                src={like.photo}
                                alt={like.name}
                                fill
                                sizes="180px"
                                className="object-cover"
                              />
                            ) : (
                              <div className="from-accent/25 to-surface absolute inset-0 bg-gradient-to-b" />
                            )}
                            <div className="absolute inset-0 bg-gradient-to-t from-black/88 via-black/20 to-transparent" />
                            <div className="absolute inset-x-0 bottom-0 flex flex-col gap-1.5 p-2.5">
                              <p className="truncate text-[12.5px] leading-tight font-bold text-white">
                                {firstName(like.name)}
                                <span className="font-medium text-white/60">
                                  , {like.age}
                                </span>
                              </p>
                              {like.note ? (
                                <p className="mt-0.5 line-clamp-2 text-[10px] leading-snug text-white/60 italic">
                                  “{like.note}”
                                </p>
                              ) : null}
                              <LikeBackButton
                                targetId={like.userId}
                                name={firstName(like.name)}
                              />
                            </div>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {matches.length === 0 ? (
                <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
                  <Heart size={22} strokeWidth={1.5} className="text-muted" aria-hidden />
                  <p className="text-[13px] font-bold">No matches yet</p>
                  <p className="text-muted text-[12px]">
                    Like someone in Discover. If they like you back, they show up here.
                  </p>
                  <Link
                    href="/discover"
                    className="accent-gradient text-canvas tap mt-2 flex h-10 items-center rounded-full px-4 text-[12px] font-bold"
                  >
                    Go to Discover
                  </Link>
                </div>
              ) : (
                <ul className="grid grid-cols-2 gap-3">
                  {matches.map((match) => (
                    <li key={match.matchId}>
                      <Link
                        href={`/chat/${match.matchId}`}
                        className="tap relative block overflow-hidden rounded-[20px] border border-white/8 active:scale-[0.98]"
                      >
                        <div className="relative aspect-[3/4] bg-[var(--color-raised)]">
                          {match.photo ? (
                            <Image
                              src={match.photo}
                              alt={match.name}
                              fill
                              sizes="200px"
                              className="object-cover"
                            />
                          ) : null}
                          <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/15 to-transparent" />

                          {!match.lastMessage ? (
                            <span className="accent-gradient absolute top-2 left-2 rounded-full px-2 py-0.5 text-[9px] font-extrabold tracking-wide text-white uppercase">
                              New
                            </span>
                          ) : null}
                          {match.unread > 0 ? (
                            <span className="bg-accent text-canvas absolute top-2 right-2 grid size-5 place-items-center rounded-full text-[10px] font-extrabold">
                              {match.unread}
                            </span>
                          ) : null}

                          <div className="absolute inset-x-0 bottom-0 p-3">
                            <p className="truncate text-[14px] leading-tight font-extrabold text-white">
                              {firstName(match.name)}
                              <span className="font-medium text-white/70">
                                , {match.age}
                              </span>
                            </p>
                            <p className="mt-0.5 truncate text-[10px] text-white/65">
                              {match.lastMessage ?? "Say hi 👋"}
                            </p>
                            <p className="text-disabled mt-1 text-[9px] font-semibold">
                              {stamp(match.lastMessageAt ?? match.matchedAt)}
                            </p>
                          </div>
                        </div>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </section>
  );
}
