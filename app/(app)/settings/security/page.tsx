import type { Metadata } from "next";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { requireEligibleUser } from "@/lib/auth/session";
import { getRecentLogins } from "@/lib/safety/login-events";
import { SecurityPanel } from "./security-panel";

export const metadata: Metadata = { title: "Security" };
export const dynamic = "force-dynamic";

const WHEN = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});

/**
 * Settings → Security.
 *
 * Two promises kept in one place: the last three sign-ins are shown back to the
 * person they belong to (never hidden collection), and every permission the app
 * can ask for is listed with its live status and a one-line reason.
 */
export default async function SecurityPage() {
  const session = await requireEligibleUser();
  const logins = await getRecentLogins(session.user.id);

  return (
    <div className="flex flex-col gap-5 px-4 pt-3 pb-8">
      <header className="flex items-center gap-2">
        <Link
          href="/settings"
          aria-label="Back to profile"
          className="text-muted active:bg-raised -ml-2 inline-flex size-10 items-center justify-center rounded-full"
        >
          <ChevronLeft size={20} strokeWidth={1.8} aria-hidden />
        </Link>
        <h1 className="text-lg font-bold">Security</h1>
      </header>

      <section className="bg-surface flex flex-col gap-3 rounded-3xl border border-white/10 p-4">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-semibold">Recent sign-in locations</h2>
          <span className="text-disabled text-[11px]">last 3</span>
        </div>

        {logins.length === 0 ? (
          <p className="text-muted text-[13px]">
            No sign-ins logged yet. This list fills the next time you log in.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-white/5">
            {logins.map((entry) => (
              <li
                key={entry.id}
                className="flex flex-col gap-0.5 py-2.5 first:pt-0 last:pb-0"
              >
                <span className="text-[13px] font-medium">
                  {WHEN.format(new Date(entry.createdAt))}
                </span>
                <span className="text-muted text-xs">
                  {entry.device ?? "Unknown device"} ·{" "}
                  {entry.hasLocation ? "location saved" : "location unavailable"}
                </span>
              </li>
            ))}
          </ul>
        )}

        <p className="text-disabled text-[11px] leading-relaxed">
          We keep your last 3 sign-ins to help keep the campus safe. This is never shown
          to other students, and each one is deleted 90 days after it is written.{" "}
          <Link
            href="/legal/privacy"
            className="text-accent underline underline-offset-2"
          >
            Privacy Policy
          </Link>
        </p>
      </section>

      <SecurityPanel />
    </div>
  );
}
