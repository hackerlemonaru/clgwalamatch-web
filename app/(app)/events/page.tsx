import { ArrowUpRight, CalendarDays, Plus, Sparkles, Video } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import type { Metadata } from "next";
import { requireEligibleUser } from "@/lib/auth/session";
import {
  EVENT_KINDS,
  eventKind,
  eventWhen,
  lookingForLabel,
  seatsLabel,
} from "@/lib/events/meta";
import { listEvents } from "@/lib/events/queries";

export const metadata: Metadata = { title: "Events" };
export const dynamic = "force-dynamic";

const QUICK_ACTIONS = [
  {
    href: "/events?kind=hackathon",
    title: "Hackathon teammates",
    body: "Find a builder before the form closes",
    emoji: "⚡",
    gradient: "from-[#FF4D6D]/90 to-[#FF9A5C]/70",
  },
  {
    href: "/events?kind=study",
    title: "Study circles",
    body: "Shared deadlines, silent rooms",
    emoji: "📚",
    gradient: "from-[#1098AD]/90 to-[#22B8CF]/60",
  },
  {
    href: "/events/new",
    title: "Post your own",
    body: "One form, everyone on campus sees it",
    emoji: "✨",
    gradient: "from-[#6C63FF]/90 to-[#B197FC]/60",
  },
] as const;

export default async function EventsPage({
  searchParams,
}: {
  searchParams: Promise<{ kind?: string; scope?: string }>;
}) {
  const { kind, scope } = await searchParams;
  const session = await requireEligibleUser();

  const onlyMine = scope === "mine";
  const activeKind = EVENT_KINDS.some((entry) => entry.value === kind) ? kind : undefined;

  const list = await listEvents(session.user.id, {
    kind: activeKind,
    mine: onlyMine,
  });

  return (
    <div className="pt-safe flex flex-col gap-5 px-4">
      <header className="flex items-start justify-between px-1">
        <div>
          <p className="text-accent text-[11px] font-bold tracking-[0.16em] uppercase">
            Campus board
          </p>
          <h1 className="text-2xl">Events</h1>
          <p className="text-muted text-sm">
            Hackathons, fests and plans that need one more person.
          </p>
        </div>
        <Link
          href="/events/new"
          className="accent-gradient text-canvas tap mt-1 flex h-10 items-center gap-1.5 rounded-full px-4 text-sm font-bold shadow-[0_8px_24px_-8px_rgba(255,77,109,0.9)]"
        >
          <Plus size={16} strokeWidth={2.5} aria-hidden /> Post
        </Link>
      </header>

      <ul className="no-scrollbar -mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-1">
        {QUICK_ACTIONS.map((action) => (
          <li key={action.title} className="w-[62%] shrink-0 snap-start">
            <Link
              href={action.href}
              className={`tap relative flex h-[132px] flex-col justify-between overflow-hidden rounded-[22px] bg-gradient-to-br ${action.gradient} p-4 text-white`}
            >
              <span className="absolute -right-3 -bottom-5 text-[68px] leading-none opacity-25 select-none">
                {action.emoji}
              </span>
              <ArrowUpRight size={18} className="opacity-80" aria-hidden />
              <span className="relative">
                <span className="block text-[15px] leading-tight font-extrabold">
                  {action.title}
                </span>
                <span className="mt-0.5 block text-[11px] leading-snug text-white/80">
                  {action.body}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>

      <div className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4">
        <Chip href="/events" active={!activeKind && !onlyMine}>
          All
        </Chip>
        <Chip href="/events?scope=mine" active={onlyMine}>
          Mine
        </Chip>
        {EVENT_KINDS.map((entry) => (
          <Chip
            key={entry.value}
            href={`/events?kind=${entry.value}`}
            active={activeKind === entry.value}
          >
            {entry.emoji} {entry.label}
          </Chip>
        ))}
      </div>

      {list.length === 0 ? (
        <div className="card flex flex-col items-center gap-2 px-6 py-14 text-center">
          <CalendarDays size={26} strokeWidth={1.5} className="text-muted" aria-hidden />
          <p className="font-bold">
            {onlyMine ? "You haven't joined anything yet" : "Nothing here yet"}
          </p>
          <p className="text-muted max-w-[30ch] text-sm">
            {onlyMine
              ? "Join an event and it shows up here with the people going."
              : "Be the first to post. A hackathon team or a study circle takes one minute."}
          </p>
          <Link
            href="/events/new"
            className="accent-gradient text-canvas tap mt-3 flex h-11 items-center gap-1.5 rounded-full px-5 text-sm font-bold"
          >
            <Sparkles size={15} aria-hidden /> Post an event
          </Link>
        </div>
      ) : (
        <ul className="flex flex-col gap-3">
          {list.map((event) => {
            const meta = eventKind(event.kind);
            return (
              <li key={event.id} className="enter">
                <Link
                  href={`/events/${event.id}`}
                  className="card tap block overflow-hidden active:scale-[0.99]"
                >
                  <div
                    className={`relative h-[86px] bg-gradient-to-br ${meta.gradient} px-4 pt-3`}
                  >
                    <span
                      aria-hidden
                      className="absolute -right-2 -bottom-6 text-[86px] leading-none opacity-25 select-none"
                    >
                      {meta.emoji}
                    </span>
                    <div className="relative flex items-center gap-1.5">
                      <span className="rounded-full bg-black/25 px-2.5 py-1 text-[10px] font-bold tracking-wide text-white uppercase backdrop-blur">
                        {meta.label}
                      </span>
                      {event.mode === "online" ? (
                        <span className="flex items-center gap-1 rounded-full bg-black/25 px-2 py-1 text-[10px] font-semibold text-white backdrop-blur">
                          <Video size={10} aria-hidden /> Online
                        </span>
                      ) : null}
                      {event.joined ? (
                        <span className="ml-auto rounded-full bg-white px-2.5 py-1 text-[10px] font-bold text-black">
                          {event.isMine ? "Hosting" : "Going"}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 p-4">
                    <div className="flex items-center justify-between text-[11px] font-semibold">
                      <span className="text-accent">{eventWhen(event.startsAt)}</span>
                      <span className="text-muted">
                        {seatsLabel(event.capacity, event.going)}
                      </span>
                    </div>
                    <h2 className="text-base leading-snug font-extrabold">
                      {event.title}
                    </h2>
                    <p className="text-muted line-clamp-2 text-[13px] leading-snug">
                      {event.description}
                    </p>

                    <div className="mt-1 flex items-center gap-2 border-t border-white/6 pt-3">
                      <span className="relative size-7 shrink-0 overflow-hidden rounded-full bg-[var(--color-raised)]">
                        {event.host.photo ? (
                          <Image
                            src={event.host.photo}
                            alt={event.host.name}
                            fill
                            sizes="28px"
                            className="object-cover"
                          />
                        ) : null}
                      </span>
                      <span className="text-muted min-w-0 flex-1 truncate text-[11px]">
                        by {event.host.name}
                        {event.venue ? ` · ${event.venue}` : ""}
                      </span>
                      {event.lookingFor !== "anyone" ? (
                        <span className="text-accent bg-accent/12 shrink-0 rounded-full px-2 py-1 text-[10px] font-bold">
                          {lookingForLabel(event.lookingFor)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Chip({
  href,
  active,
  children,
}: {
  href: string;
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={[
        "tap flex h-9 shrink-0 items-center rounded-full px-3.5 text-[12px] font-semibold",
        active
          ? "bg-ink text-canvas"
          : "text-muted border border-white/8 bg-white/4 backdrop-blur",
      ].join(" ")}
    >
      {children}
    </Link>
  );
}
