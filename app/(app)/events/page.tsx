import { ArrowUpRight, CalendarDays, MapPin, Plus, Sparkles, Video } from "lucide-react";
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
import { listEvents, type EventSummary } from "@/lib/events/queries";

export const metadata: Metadata = { title: "Events" };
export const dynamic = "force-dynamic";

const QUICK_ACTIONS = [
  {
    href: "/events?kind=hackathon",
    title: "Hackathon teammates",
    body: "Find a builder",
    emoji: "⚡",
    gradient: "from-[#FF4D6D]/90 to-[#FF9A5C]/70",
  },
  {
    href: "/events?kind=study",
    title: "Study circles",
    body: "Shared deadlines",
    emoji: "📚",
    gradient: "from-[#1098AD]/90 to-[#22B8CF]/60",
  },
  {
    href: "/events/new",
    title: "Post your own",
    body: "Everyone on campus",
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

  const [featured, ...rest] = list;

  return (
    <div className="pt-safe flex flex-col gap-5 px-4">
      <header className="enter flex items-start justify-between px-1">
        <div>
          <p className="text-accent text-[11px] font-bold tracking-[0.16em] uppercase">
            Campus board
          </p>
          <h1 className="text-2xl">Events</h1>
          <p className="text-muted text-sm">
            {list.length > 0
              ? `${list.length} happening around you`
              : "Hackathons, fests and plans that need one more person."}
          </p>
        </div>
        <Link
          href="/events/new"
          className="accent-gradient text-canvas tap mt-1 flex h-10 items-center gap-1.5 rounded-full px-4 text-sm font-bold shadow-[0_8px_24px_-8px_rgba(255,77,109,0.9)]"
        >
          <Plus size={16} strokeWidth={2.5} aria-hidden /> Post
        </Link>
      </header>

      <ul className="no-scrollbar -mx-4 flex snap-x gap-2.5 overflow-x-auto px-4 pb-1">
        {QUICK_ACTIONS.map((action, index) => (
          <li
            key={action.title}
            className={`w-[58%] shrink-0 snap-start ${index === 0 ? "enter" : index === 1 ? "enter-2" : "enter-3"}`}
          >
            <Link
              href={action.href}
              className={`tap relative flex h-[96px] flex-col justify-between overflow-hidden rounded-[20px] bg-gradient-to-br ${action.gradient} p-3.5 text-white`}
            >
              <span className="absolute -right-2 -bottom-4 text-[54px] leading-none opacity-25 select-none">
                {action.emoji}
              </span>
              <ArrowUpRight size={15} className="opacity-80" aria-hidden />
              <span className="relative">
                <span className="block text-[13px] leading-tight font-extrabold">
                  {action.title}
                </span>
                <span className="mt-0.5 block text-[10.5px] text-white/80">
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
        <div className="card enter flex flex-col items-center gap-2 px-6 py-14 text-center">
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
        <div className="flex flex-col gap-3.5">
          {featured ? <FeaturedBanner event={featured} /> : null}
          {rest.length > 0 ? (
            <ul className="flex flex-col gap-3">
              {rest.map((event) => (
                <li key={event.id}>
                  <EventCard event={event} />
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** The next thing happening gets the whole width and the real photograph. */
function FeaturedBanner({ event }: { event: EventSummary }) {
  const meta = eventKind(event.kind);
  return (
    <Link
      href={`/events/${event.id}`}
      className="tap enter relative block overflow-hidden rounded-[26px] border border-white/10 active:scale-[0.99]"
    >
      <div className="relative h-[228px]">
        {event.banner ? (
          <Image
            src={event.banner}
            alt=""
            fill
            sizes="430px"
            priority
            className="object-cover"
          />
        ) : (
          // A soft light instead of a giant emoji: a scaled glyph reads as a
          // stray shape behind the headline, not as decoration.
          <div className={`absolute inset-0 bg-gradient-to-br ${meta.gradient}`}>
            <span
              aria-hidden
              className="absolute -top-12 -right-10 size-48 rounded-full bg-white/18 blur-3xl"
            />
            <span
              aria-hidden
              className="absolute -bottom-16 -left-8 size-44 rounded-full bg-black/25 blur-3xl"
            />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-black/92 via-black/35 to-black/10" />

        <div className="absolute inset-x-4 top-3.5 flex items-center gap-1.5">
          <span className="rounded-full bg-[var(--color-accent)] px-2.5 py-1 text-[9.5px] font-extrabold tracking-[0.1em] text-white uppercase">
            Next up
          </span>
          <span className="rounded-full bg-black/40 px-2.5 py-1 text-[9.5px] font-bold tracking-wide text-white/90 uppercase backdrop-blur">
            {meta.label}
          </span>
          {event.mode === "online" ? (
            <span className="flex items-center gap-1 rounded-full bg-black/40 px-2 py-1 text-[9.5px] font-semibold text-white backdrop-blur">
              <Video size={10} aria-hidden /> Online
            </span>
          ) : null}
        </div>

        <div className="absolute inset-x-4 bottom-4">
          <p className="text-[11px] font-bold tracking-wide text-[var(--color-accent-soft)] uppercase">
            {eventWhen(event.startsAt)}
          </p>
          <h2 className="mt-1 line-clamp-2 text-[21px] leading-[1.15] font-extrabold text-white">
            {event.title}
          </h2>
          <div className="mt-2 flex items-center gap-3 text-[11px] text-white/70">
            <span className="flex min-w-0 items-center gap-1">
              <MapPin size={11} aria-hidden />
              <span className="truncate">
                {event.mode === "online"
                  ? "Online"
                  : [event.venue, event.city].filter(Boolean).join(", ") || "Campus"}
              </span>
            </span>
            <span className="shrink-0 font-semibold text-white/85">
              {seatsLabel(event.capacity, event.going)}
            </span>
          </div>
        </div>
      </div>
    </Link>
  );
}

function EventCard({ event }: { event: EventSummary }) {
  const meta = eventKind(event.kind);
  const start = event.startsAt;

  return (
    <Link
      href={`/events/${event.id}`}
      className="card tap block overflow-hidden active:scale-[0.99]"
    >
      {event.banner ? (
        <div className="relative h-[124px]">
          <Image src={event.banner} alt="" fill sizes="430px" className="object-cover" />
          <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent" />
          <div className="absolute inset-x-3 top-2.5 flex items-center gap-1.5">
            <span className="rounded-full bg-black/45 px-2 py-0.5 text-[9px] font-bold tracking-wide text-white uppercase backdrop-blur">
              {meta.label}
            </span>
            {event.joined ? (
              <span className="ml-auto rounded-full bg-white px-2 py-0.5 text-[9px] font-bold text-black">
                {event.isMine ? "Hosting" : "Going"}
              </span>
            ) : null}
          </div>
          <p className="absolute inset-x-3 bottom-2 text-[13px] font-bold text-white">
            {eventWhen(start)}
          </p>
        </div>
      ) : null}

      <div className="flex gap-3 p-3.5">
        {/* Calendar tile: the date is the first thing anyone scans for. */}
        <div
          className={`relative flex size-[52px] shrink-0 flex-col items-center justify-center overflow-hidden rounded-[16px] bg-gradient-to-br ${meta.gradient} text-white`}
        >
          <span className="text-[9px] font-bold tracking-[0.1em] uppercase opacity-90">
            {start.toLocaleDateString("en-IN", { month: "short" })}
          </span>
          <span className="text-[19px] leading-none font-extrabold">
            {start.getDate()}
          </span>
          {event.banner ? null : (
            <span
              aria-hidden
              className="absolute -right-1 -bottom-2 text-[26px] opacity-30"
            >
              {meta.emoji}
            </span>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-accent text-[10.5px] font-bold tracking-wide uppercase">
              {eventWhen(start)}
            </span>
            {event.lookingFor !== "anyone" ? (
              <span className="text-accent bg-accent/12 ml-auto shrink-0 rounded-full px-2 py-0.5 text-[9px] font-bold">
                {lookingForLabel(event.lookingFor)}
              </span>
            ) : null}
          </div>
          <h2 className="mt-0.5 line-clamp-2 text-[15px] leading-snug font-extrabold">
            {event.title}
          </h2>
          <p className="text-muted mt-1 flex items-center gap-2 text-[10.5px]">
            <span className="flex min-w-0 items-center gap-1">
              <MapPin size={10} aria-hidden />
              <span className="truncate">
                {event.mode === "online"
                  ? "Online"
                  : [event.venue, event.city].filter(Boolean).join(", ") || "Campus"}
              </span>
            </span>
            <span className="shrink-0 font-semibold">
              {seatsLabel(event.capacity, event.going)}
            </span>
            {event.joined ? (
              <span className="text-success shrink-0 font-bold">
                {event.isMine ? "Hosting" : "Going"}
              </span>
            ) : null}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2 border-t border-white/6 px-3.5 py-2.5">
        <span className="relative size-6 shrink-0 overflow-hidden rounded-full bg-[var(--color-raised)]">
          {event.host.photo ? (
            <Image
              src={event.host.photo}
              alt={event.host.name}
              fill
              sizes="24px"
              className="object-cover"
            />
          ) : null}
        </span>
        <span className="text-muted min-w-0 flex-1 truncate text-[10.5px]">
          by {event.host.name}
          {event.venue ? ` · ${event.venue}` : ""}
        </span>
        <span className="text-disabled flex shrink-0 items-center gap-1 text-[10px] font-semibold">
          Open
          <ArrowUpRight size={11} aria-hidden />
        </span>
      </div>
    </Link>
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
