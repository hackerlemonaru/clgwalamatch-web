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
        <h1 className="text-xl font-bold">Matches</h1>
        <p className="text-muted text-sm">
          {matches.length > 0
            ? `${matches.length} ${matches.length === 1 ? "person" : "people"} liked you back`
            : "Mutual likes land here"}
        </p>
      </header>

      {likes.length > 0 ? (
        <section className="flex flex-col gap-3">
          <h2 className="text-muted flex items-center gap-1.5 px-1 text-sm font-semibold">
            <Sparkles size={14} aria-hidden /> They liked you · {likes.length}
          </h2>
          <ul className="-mx-1 flex snap-x gap-3 overflow-x-auto px-1 pb-1">
            {likes.map((like) => (
              <li
                key={like.userId}
                className="bg-surface border-line w-40 shrink-0 snap-start overflow-hidden rounded-2xl border"
              >
                <div className="relative aspect-[4/5]">
                  {like.photo ? (
                    <Image
                      src={like.photo}
                      alt={like.name}
                      fill
                      sizes="160px"
                      className="object-cover"
                    />
                  ) : (
                    <div className="from-accent/30 to-surface absolute inset-0 bg-gradient-to-b" />
                  )}
                  {like.note ? (
                    <p className="absolute inset-x-0 bottom-0 line-clamp-3 bg-black/65 px-2 py-1.5 text-[11px] text-white">
                      “{like.note}”
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-col gap-2 p-2">
                  <p className="truncate text-sm font-semibold">
                    {firstName(like.name)}
                    <span className="text-muted font-normal">, {like.age}</span>
                  </p>
                  <LikeBackButton targetId={like.userId} name={firstName(like.name)} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="flex flex-col gap-2">
        <h2 className="text-muted px-1 text-sm font-semibold">Your matches</h2>
        {matches.length === 0 ? (
          <div className="border-line flex flex-col items-center gap-2 rounded-2xl border border-dashed px-6 py-12 text-center">
            <Heart size={26} strokeWidth={1.5} className="text-muted" aria-hidden />
            <p className="font-semibold">No matches yet</p>
            <p className="text-muted text-sm">
              Like someone in Discover. If they like you back, they show up here.
            </p>
            <Link
              href="/discover"
              className="bg-accent text-canvas mt-2 flex h-10 items-center rounded-full px-5 text-sm font-semibold"
            >
              Go to Discover
            </Link>
          </div>
        ) : (
          <ul className="flex flex-col">
            {matches.map((match) => (
              <li key={match.matchId}>
                <Link
                  href={`/chat/${match.matchId}`}
                  className="active:bg-surface flex items-center gap-3 rounded-2xl px-2 py-2.5"
                >
                  <span className="relative size-14 shrink-0 overflow-hidden rounded-2xl bg-[var(--color-raised)]">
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
                      <span className="truncate font-semibold">
                        {match.name}
                        <span className="text-muted font-normal">, {match.age}</span>
                      </span>
                      <span className="text-disabled shrink-0 text-xs">
                        {relativeTime(match.lastMessageAt ?? match.matchedAt)}
                      </span>
                    </span>
                    <span className="text-muted truncate text-sm">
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
      </section>
    </div>
  );
}
