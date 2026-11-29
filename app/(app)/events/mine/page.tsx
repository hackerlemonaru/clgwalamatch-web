import { CalendarDays, ChevronLeft, Plus, Sparkles } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { EventCard } from "@/components/app/event-card";
import { requireEligibleUser } from "@/lib/auth/session";
import { listEvents } from "@/lib/events/queries";

export const metadata: Metadata = { title: "My events" };
export const dynamic = "force-dynamic";

type Tab = "hosting" | "going";

/**
 * My events.
 *
 * Two separate lists, because "hosting" and "going" answer different questions
 * — one is "who is coming to mine", the other is "what did I sign up for". A
 * single mixed feed made both hard to scan. Hosting is the default tab: the
 * person who just posted an event is the one who opens this page.
 */
export default async function MyEventsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  const { tab } = await searchParams;
  const active: Tab = tab === "going" ? "going" : "hosting";

  const session = await requireEligibleUser();
  const [hosting, going] = await Promise.all([
    listEvents(session.user.id, { hosted: true }),
    listEvents(session.user.id, { attending: true }),
  ]);

  const list = active === "hosting" ? hosting : going;

  return (
    <div className="pt-safe flex flex-col gap-4 px-4 pb-4">
      <header className="enter flex items-start gap-2 px-1">
        <Link
          href="/events"
          aria-label="Back to events"
          className="text-muted active:bg-raised mt-1 -ml-2 inline-flex size-10 shrink-0 items-center justify-center rounded-full"
        >
          <ChevronLeft size={20} strokeWidth={1.8} aria-hidden />
        </Link>
        <div className="min-w-0 flex-1">
          <p className="text-accent text-[11px] font-bold tracking-[0.16em] uppercase">
            Your board
          </p>
          <h1 className="text-2xl">My events</h1>
        </div>
        <Link
          href="/events/new"
          className="accent-gradient text-canvas tap mt-1 flex h-10 shrink-0 items-center gap-1.5 rounded-full px-4 text-sm font-bold shadow-[0_8px_24px_-8px_rgba(255,77,109,0.9)]"
        >
          <Plus size={16} strokeWidth={2.5} aria-hidden /> Post my event
        </Link>
      </header>

      <div
        role="tablist"
        aria-label="My events"
        className="bg-surface flex rounded-full border border-white/8 p-1"
      >
        <TabLink href="/events/mine" active={active === "hosting"} count={hosting.length}>
          Hosting
        </TabLink>
        <TabLink
          href="/events/mine?tab=going"
          active={active === "going"}
          count={going.length}
        >
          Going
        </TabLink>
      </div>

      {list.length === 0 ? (
        <div className="card enter flex flex-col items-center gap-2 px-6 py-12 text-center">
          <CalendarDays size={26} strokeWidth={1.5} className="text-muted" aria-hidden />
          <p className="font-bold">
            {active === "hosting"
              ? "You aren't hosting anything yet"
              : "Nothing joined yet"}
          </p>
          <p className="text-muted max-w-[30ch] text-sm">
            {active === "hosting"
              ? "Post a hackathon team, a study circle or a plan that needs one more person. It shows up here with everyone going."
              : "Join something from the board and it lands here, so you know where you said you'd be."}
          </p>
          <Link
            href={active === "hosting" ? "/events/new" : "/events"}
            className="accent-gradient text-canvas tap mt-3 flex h-11 items-center gap-1.5 rounded-full px-5 text-sm font-bold"
          >
            <Sparkles size={15} aria-hidden />
            {active === "hosting" ? "Post an event" : "Browse events"}
          </Link>
        </div>
      ) : (
        <ul className="flex flex-col gap-3">
          {list.map((event) => (
            <li key={event.id}>
              <EventCard event={event} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TabLink({
  href,
  active,
  count,
  children,
}: {
  href: string;
  active: boolean;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      role="tab"
      aria-selected={active}
      className={[
        "tap flex h-10 flex-1 items-center justify-center gap-1.5 rounded-full text-[13px] font-semibold transition-colors",
        active ? "bg-ink text-canvas" : "text-muted",
      ].join(" ")}
    >
      {children}
      <span
        className={[
          "rounded-full px-1.5 py-0.5 text-[10px] font-bold",
          active ? "bg-canvas/15 text-canvas" : "text-muted bg-white/8",
        ].join(" ")}
      >
        {count}
      </span>
    </Link>
  );
}
