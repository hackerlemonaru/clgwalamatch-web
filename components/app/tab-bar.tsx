"use client";

import { motion } from "framer-motion";
import { CalendarDays, Compass, MessageCircle, Newspaper, User } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { haptic } from "@/lib/haptics";

const TABS = [
  { href: "/discover", label: "Discover", icon: Compass },
  { href: "/samachar", label: "Samachar", icon: Newspaper },
  { href: "/events", label: "Events", icon: CalendarDays },
  { href: "/chat", label: "Chat", icon: MessageCircle },
  { href: "/settings", label: "Profile", icon: User },
] as const;

/**
 * Floating glass tab bar.
 *
 * Three things make it feel native rather than web:
 *  - it detaches from the edge and floats over the content,
 *  - the active pill slides between tabs on a spring,
 *  - the tapped tab highlights on pointer-down, before navigation, so the app
 *    never feels like it is waiting on the network.
 *
 * All five destinations are warmed with router.prefetch() after mount and
 * again on pointer-down, so the RSC payload is already in the client router
 * cache by the time a thumb lands. `<Link prefetch={true}>` matters here: the
 * bare `prefetch` prop is "auto", which only warms the loading boundary for a
 * dynamic route — the page data itself is what costs the second.
 */
export function TabBar() {
  const pathname = usePathname();
  const router = useRouter();
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    // Warm every tab once the first page is interactive, in idle time so it
    // never competes with the page the student is actually looking at.
    const warm = () => {
      for (const tab of TABS) router.prefetch(tab.href);
    };
    const idle = window.requestIdleCallback?.(warm) ?? window.setTimeout(warm, 400);
    setPending(null);
    return () => {
      window.cancelIdleCallback?.(idle as number);
      window.clearTimeout(idle as number);
    };
  }, [pathname, router]);

  const current =
    TABS.find((tab) => pathname === tab.href || pathname.startsWith(`${tab.href}/`))
      ?.href ?? null;
  const active = pending ?? current;

  // A conversation is a full-screen room: the composer owns the bottom edge.
  // Anonymous chat is the same kind of room, so it hides the bar too.
  if (/^\/(chat|anon)\/[^/]+$/.test(pathname)) return null;

  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-40 mx-auto w-full max-w-[430px] px-3 lg:hidden"
      style={{ paddingBottom: "calc(0.5rem + var(--safe-bottom))" }}
    >
      {/* Stronger than the sheet glass: a bright event card scrolling underneath
          must not wash the labels out. */}
      <ul className="glass-strong relative flex h-[var(--tabbar-height)] items-stretch rounded-[26px] border border-white/10 p-1.5">
        {TABS.map(({ href, label, icon: Icon }) => {
          const isActive = active === href;
          return (
            <li key={href} className="relative flex-1">
              <Link
                href={href}
                prefetch={true}
                aria-current={current === href ? "page" : undefined}
                onPointerDown={() => {
                  // A thumb that is already on the glass is a certain tap:
                  // start warming the route now, not on the click event.
                  router.prefetch(href);
                  setPending(href);
                  // The lightest tick in the app: a tab change is the most
                  // frequent gesture, so 8 ms reads as "registered", not as a
                  // buzz. Respects the Settings switch and no-ops on iOS.
                  haptic("tab");
                }}
                className="relative flex h-full flex-col items-center justify-center gap-1"
              >
                {isActive ? (
                  <motion.span
                    layoutId="tab-pill"
                    transition={{ type: "spring", stiffness: 420, damping: 34 }}
                    className="absolute inset-x-1 inset-y-0 rounded-[20px] bg-white/8"
                    aria-hidden
                  />
                ) : null}
                <motion.span
                  animate={{
                    y: isActive ? -1 : 0,
                    scale: isActive ? 1.08 : 1,
                  }}
                  transition={{ type: "spring", stiffness: 420, damping: 26 }}
                  className="relative z-10"
                >
                  <Icon
                    size={21}
                    strokeWidth={isActive ? 2.1 : 1.6}
                    className={isActive ? "text-accent" : "text-muted"}
                    aria-hidden
                  />
                </motion.span>
                <span
                  className={[
                    "relative z-10 text-[10px] font-semibold tracking-tight transition-colors",
                    isActive ? "text-ink" : "text-muted",
                  ].join(" ")}
                >
                  {label}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
