"use client";

import { CalendarDays, Compass, MessageCircle, Newspaper, User } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/discover", label: "Discover", icon: Compass },
  { href: "/samachar", label: "Samachar", icon: Newspaper },
  { href: "/events", label: "Events", icon: CalendarDays },
  { href: "/chat", label: "Chat", icon: MessageCircle },
  { href: "/settings", label: "Settings", icon: User },
] as const;

/**
 * Desktop chrome, hidden entirely below lg.
 *
 * Icons-only from 1024px (84px rail), labels from 1280px (240px). The phone tab
 * bar is untouched; this only replaces it where there is a pointer.
 */
export function DesktopSidebar() {
  const pathname = usePathname();

  return (
    <aside className="fixed inset-y-0 left-0 z-40 hidden w-[84px] flex-col border-r border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-4 lg:flex xl:w-[240px] xl:px-3">
      <Link
        href="/discover"
        aria-label="clgwalamatch — discover"
        className="mb-6 flex items-center gap-2.5 px-2 xl:px-1"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-xl text-[16px] font-extrabold text-[var(--color-canvas)] [background:var(--gradient-accent)]">
          c
        </span>
        <span className="hidden text-[15px] font-extrabold tracking-[-0.03em] xl:block">
          clgwalamatch
        </span>
      </Link>

      <nav aria-label="Main" className="flex flex-1 flex-col gap-1">
        {LINKS.map(({ href, label, icon: Icon }) => {
          const active = pathname === href || pathname.startsWith(`${href}/`);
          return (
            <Link
              key={href}
              href={href}
              prefetch={true}
              aria-current={active ? "page" : undefined}
              className={[
                "flex h-11 items-center gap-3 rounded-xl px-3 text-[13px] font-semibold transition-colors",
                active
                  ? "bg-[var(--color-accent)]/14 text-[var(--color-ink)]"
                  : "text-[var(--color-muted)] hover:bg-[var(--color-raised)] hover:text-[var(--color-ink)]",
              ].join(" ")}
            >
              <Icon
                size={20}
                strokeWidth={active ? 2.2 : 1.6}
                className={active ? "shrink-0 text-[var(--color-accent)]" : "shrink-0"}
                aria-hidden
              />
              <span className="hidden xl:block">{label}</span>
            </Link>
          );
        })}
      </nav>

      <p className="hidden px-2 text-[10px] leading-relaxed text-[var(--color-disabled)] xl:block">
        18+ campus dating.
        <br />
        Made in India.
      </p>
    </aside>
  );
}
