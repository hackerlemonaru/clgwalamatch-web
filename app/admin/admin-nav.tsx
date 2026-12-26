"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  BarChart3,
  HeartHandshake,
  Server,
  History,
  LayoutDashboard,
  MessageSquare,
  Trash2,
  Users,
} from "lucide-react";

const LINKS = [
  { href: "/admin", label: "Overview", icon: LayoutDashboard },
  { href: "/admin/users", label: "Users", icon: Users },
  { href: "/admin/matches", label: "Matches", icon: HeartHandshake },
  { href: "/admin/chats", label: "Chats", icon: MessageSquare },
  { href: "/admin/aggregate", label: "Aggregate", icon: BarChart3 },
  { href: "/admin/infrastructure", label: "Infrastructure", icon: Server },
  { href: "/admin/audit", label: "Audit", icon: History },
  { href: "/admin/orphans", label: "Orphans", icon: Trash2 },
] as const;

export function AdminNav({ email }: { email: string }) {
  const pathname = usePathname();

  return (
    <header className="sticky top-0 z-30 border-b border-[var(--color-line)] bg-[color-mix(in_oklab,var(--color-canvas)_88%,transparent)] backdrop-blur-xl">
      <div className="mx-auto flex w-full max-w-[1180px] flex-col gap-2 px-4 py-3 sm:px-6">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-baseline gap-2">
            <span className="text-[10px] font-extrabold tracking-[0.2em] text-[var(--color-accent)] uppercase">
              clgwalamatch
            </span>
            <span className="text-[13px] font-bold">Admin</span>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden max-w-[220px] truncate text-[11px] text-[var(--color-muted)] sm:block">
              {email}
            </span>
            <Link
              href="/settings"
              className="rounded-full border border-[var(--color-line)] px-3 py-1.5 text-[11px] font-semibold text-[var(--color-muted)] hover:text-[var(--color-ink)]"
            >
              Exit admin
            </Link>
          </div>
        </div>
        <nav
          aria-label="Admin"
          className="no-scrollbar -mx-1 flex gap-1 overflow-x-auto px-1"
        >
          {LINKS.map(({ href, label, icon: Icon }) => {
            const active =
              href === "/admin" ? pathname === "/admin" : pathname.startsWith(href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={[
                  "flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-semibold transition-colors",
                  active
                    ? "bg-[var(--color-accent)] text-[var(--color-canvas)]"
                    : "text-[var(--color-muted)] hover:bg-[var(--color-raised)]",
                ].join(" ")}
              >
                <Icon size={14} aria-hidden />
                {label}
              </Link>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
