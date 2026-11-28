import { ArrowLeft, CalendarClock, MapPin, Users, Video } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { requireEligibleUser } from "@/lib/auth/session";
import {
  eventDate,
  eventKind,
  eventWhen,
  lookingForLabel,
  seatsLabel,
} from "@/lib/events/meta";
import { getEvent } from "@/lib/events/queries";
import { JoinButton } from "./join-button";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const session = await requireEligibleUser();
  const found = await getEvent(id, session.user.id);
  return { title: found?.event.title ?? "Event" };
}

export default async function EventPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await requireEligibleUser();
  const found = await getEvent(id, session.user.id);
  if (!found) notFound();

  const { event, attendees } = found;
  const meta = eventKind(event.kind);
  const full = Boolean(event.capacity && event.going >= event.capacity);

  return (
    <div className="relative flex flex-1 flex-col">
      <div
        className={`relative h-[240px] overflow-hidden bg-gradient-to-br ${meta.gradient} px-4`}
        style={{ paddingTop: "calc(0.75rem + var(--safe-top))" }}
      >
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
          <span
            aria-hidden
            className="absolute -right-6 -bottom-10 text-[190px] leading-none opacity-25 select-none"
          >
            {meta.emoji}
          </span>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-[var(--color-canvas)] via-black/30 to-black/25" />

        <Link
          href="/events"
          aria-label="Back to events"
          className="tap relative grid size-10 place-items-center rounded-full bg-black/35 text-white backdrop-blur-md"
        >
          <ArrowLeft size={20} aria-hidden />
        </Link>

        <div className="absolute inset-x-4 bottom-8">
          <div className="flex items-center gap-1.5">
            <span className="rounded-full bg-black/40 px-2.5 py-1 text-[9.5px] font-bold tracking-[0.12em] text-white uppercase backdrop-blur">
              {meta.label}
            </span>
            <span className="rounded-full bg-black/40 px-2.5 py-1 text-[9.5px] font-bold tracking-wide text-white/85 uppercase backdrop-blur">
              {event.audience === "campus" ? "My campus" : "Whole metro"}
            </span>
            <span className="flex items-center gap-1 rounded-full bg-black/40 px-2.5 py-1 text-[9.5px] font-semibold text-white/85 backdrop-blur">
              {event.mode === "online" ? (
                <Video size={10} aria-hidden />
              ) : (
                <MapPin size={10} aria-hidden />
              )}
              {event.mode === "online" ? "Online" : "On campus"}
            </span>
          </div>
          <p className="mt-2 text-[11px] font-bold tracking-[0.14em] text-[var(--color-accent-soft)] uppercase">
            {eventWhen(event.startsAt)}
          </p>
        </div>
      </div>

      <div className="relative -mt-6 flex flex-1 flex-col gap-5 rounded-t-[28px] bg-[var(--color-canvas)] px-4 pt-5 pb-[calc(var(--tabbar-height)+var(--safe-bottom)+5.5rem)]">
        <header className="flex flex-col gap-2">
          <h1 className="text-xl leading-tight">{event.title}</h1>
          <div className="flex flex-wrap items-center gap-2">
            <span className="bg-accent/12 text-accent rounded-full px-2.5 py-1 text-[11px] font-bold">
              {seatsLabel(event.capacity, event.going)}
            </span>
            {event.lookingFor !== "anyone" ? (
              <span className="rounded-full border border-white/10 px-2.5 py-1 text-[11px] font-semibold text-[var(--color-ink)]">
                {lookingForLabel(event.lookingFor)}
              </span>
            ) : null}
            {event.joined ? (
              <span className="bg-success/15 text-success rounded-full px-2.5 py-1 text-[11px] font-bold">
                {event.isMine ? "You're hosting" : "You're going"}
              </span>
            ) : null}
          </div>
        </header>

        <section className="card flex flex-col divide-y divide-white/6">
          <Row
            icon={<CalendarClock size={17} aria-hidden />}
            label="When"
            value={eventDate(event.startsAt, event.endsAt)}
          />
          <Row
            icon={
              event.mode === "online" ? (
                <Video size={17} aria-hidden />
              ) : (
                <MapPin size={17} aria-hidden />
              )
            }
            label={event.mode === "online" ? "Where" : "Venue"}
            value={
              event.mode === "online"
                ? "Link shared after you join"
                : [event.venue, event.city].filter(Boolean).join(", ") || "Campus"
            }
          />
          <Row
            icon={<Users size={17} aria-hidden />}
            label="Going"
            value={`${event.going} ${event.going === 1 ? "person" : "people"}${
              event.capacity ? ` of ${event.capacity}` : ""
            }`}
          />
        </section>

        <section className="card flex items-center gap-3 p-3.5">
          <span className="relative size-11 shrink-0 overflow-hidden rounded-full bg-[var(--color-raised)]">
            {event.host.photo ? (
              <Image
                src={event.host.photo}
                alt={event.host.name}
                fill
                sizes="44px"
                className="object-cover"
              />
            ) : null}
          </span>
          <div className="min-w-0">
            <p className="text-muted text-[11px] font-semibold tracking-wide uppercase">
              Hosted by
            </p>
            <p className="truncate text-sm font-bold">{event.host.name}</p>
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-muted text-[11px] font-bold tracking-[0.14em] uppercase">
            About this event
          </h2>
          <p className="text-[14px] leading-relaxed whitespace-pre-wrap text-[var(--color-ink)]/90">
            {event.description}
          </p>
          {event.tags.length > 0 ? (
            <ul className="mt-1 flex flex-wrap gap-2">
              {event.tags.map((tag) => (
                <li
                  key={tag}
                  className="rounded-full border border-white/8 bg-white/4 px-2.5 py-1 text-[11px] font-medium text-[var(--color-muted)]"
                >
                  #{tag}
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        {attendees.length > 0 ? (
          <section className="flex flex-col gap-3">
            <h2 className="text-muted text-[11px] font-bold tracking-[0.14em] uppercase">
              Who&apos;s in
            </h2>
            <ul className="no-scrollbar -mx-4 flex gap-3 overflow-x-auto px-4 pb-1">
              {attendees.map((person) => (
                <li key={person.userId} className="w-16 shrink-0 text-center">
                  <span className="relative mx-auto block size-14 overflow-hidden rounded-full bg-[var(--color-raised)] ring-2 ring-white/8">
                    {person.photo ? (
                      <Image
                        src={person.photo}
                        alt={person.name}
                        fill
                        sizes="56px"
                        className="object-cover"
                      />
                    ) : null}
                  </span>
                  <span className="mt-1.5 block truncate text-[11px] font-medium">
                    {person.name.split(" ")[0]}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      <div
        className="fixed inset-x-0 z-30 mx-auto w-full max-w-[430px] px-4"
        style={{ bottom: "calc(var(--tabbar-height) + var(--safe-bottom) + 0.6rem)" }}
      >
        <div className="glass rounded-full p-1.5">
          {event.isMine ? (
            <div className="flex h-12 items-center justify-center gap-2 text-[14px] font-semibold">
              You&apos;re hosting — see you there.
            </div>
          ) : (
            <JoinButton eventId={event.id} joined={event.joined} full={full} />
          )}
        </div>
      </div>
    </div>
  );
}

function Row({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <span className="text-accent grid size-9 shrink-0 place-items-center rounded-full bg-white/5">
        {icon}
      </span>
      <div className="min-w-0">
        <p className="text-muted text-[10px] font-bold tracking-[0.14em] uppercase">
          {label}
        </p>
        <p className="truncate text-[13px] font-semibold">{value}</p>
      </div>
    </div>
  );
}
