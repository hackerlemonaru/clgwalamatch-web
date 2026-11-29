import { ArrowUpRight, MapPin } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { eventKind, eventWhen, lookingForLabel, seatsLabel } from "@/lib/events/meta";
import type { EventSummary } from "@/lib/events/queries";

/**
 * One event, one card — shared by the campus board and My events so a card can
 * never drift between the two screens. Server component: no client state.
 */
export function EventCard({ event }: { event: EventSummary }) {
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
