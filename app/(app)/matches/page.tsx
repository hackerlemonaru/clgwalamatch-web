import { Heart, Sparkles } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import type { Metadata } from "next";
import { requireEligibleUser } from "@/lib/auth/session";
import { relativeTime } from "@/lib/dates";
import { firstName } from "@/lib/text";
import { getLikesYou, getMatchesForUser } from "@/lib/social/queries";
import { LikeBackButton } from "./like-back-button";

export const metadata: Metadata = { title: "Matches" };
export const dynamic = "force-dynamic";

export default async function MatchesPage() {
  const session = await requireEligibleUser();
  const [matches, likes] = await Promise.all([
    getMatchesForUser(session.user.id),
    getLikesYou(session.user.id),
  ]);

  return (
    <div className="pt-safe flex flex-col gap-6 px-4">
      <header className="px-1">
        <p className="text-accent text-[10px] font-bold tracking-[0.16em] uppercase">
          {matches.length} {matches.length === 1 ? "match" : "matches"}
        </p>
        <h1 className="text-2xl">Matches</h1>
        <p className="text-muted text-[13px]">
          {matches.length > 0 ? "Everyone who said yes back." : "Mutual likes land here."}
        </p>
      </header>

      {likes.length > 0 ? (
        <section className="flex flex-col gap-3">
          <h2 className="text-muted flex items-center gap-1.5 px-1 text-[11px] font-bold tracking-[0.12em] uppercase">
            <Sparkles size={12} className="text-accent" aria-hidden /> They liked you ·{" "}
            {likes.length}
          </h2>
          <ul className="no-scrollbar -mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-1">
            {likes.map((like) => (
              <li key={like.userId} className="w-[43%] shrink-0 snap-start">
                <div className="relative overflow-hidden rounded-[20px] border border-white/8 bg-[var(--color-surface)]">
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
                    {/* A shorter, softer scrim: the face stays lit, the text below stays legible. */}
                    <div className="absolute inset-0 bg-gradient-to-t from-black/88 via-black/20 to-transparent" />

                    <div className="absolute inset-x-0 bottom-0 flex flex-col gap-1.5 p-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-[13px] leading-tight font-bold text-white">
                          {firstName(like.name)}
                          <span className="font-medium text-white/60">, {like.age}</span>
                        </p>
                        {like.note ? (
                          <p className="mt-0.5 line-clamp-2 text-[10px] leading-snug text-white/60 italic">
                            “{like.note}”
                          </p>
                        ) : null}
                      </div>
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
        </section>
      ) : null}

      <section className="flex flex-col gap-3">
        <h2 className="text-muted px-1 text-[11px] font-bold tracking-[0.12em] uppercase">
          Your matches
        </h2>

        {matches.length === 0 ? (
          <div className="card flex flex-col items-center gap-2 px-6 py-12 text-center">
            <Heart size={26} strokeWidth={1.5} className="text-muted" aria-hidden />
            <p className="font-bold">No matches yet</p>
            <p className="text-muted text-[13px]">
              Like someone in Discover. If they like you back, they show up here.
            </p>
            <Link
              href="/discover"
              className="accent-gradient text-canvas tap mt-3 flex h-11 items-center rounded-full px-5 text-[13px] font-bold"
            >
              Go to Discover
            </Link>
          </div>
        ) : (
          <ul className="grid grid-cols-2 gap-3">
            {matches.map((match, index) => (
              <li key={match.matchId} className={index < 4 ? "enter" : undefined}>
                <Link
                  href={`/chat/${match.matchId}`}
                  className="tap relative block overflow-hidden rounded-[22px] border border-white/8 active:scale-[0.98]"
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
                        <span className="font-medium text-white/70">, {match.age}</span>
                      </p>
                      <p className="mt-0.5 truncate text-[10px] text-white/65">
                        {match.lastMessage
                          ? `${match.lastFromMe ? "You: " : ""}${match.lastMessage}`
                          : "Say hi 👋"}
                      </p>
                      <p className="text-disabled mt-1 text-[9px] font-semibold">
                        {relativeTime(match.lastMessageAt ?? match.matchedAt)}
                      </p>
                    </div>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
