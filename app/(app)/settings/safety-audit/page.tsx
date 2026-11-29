import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import { requireEligibleUser } from "@/lib/auth/session";
import { isOwnerEmail } from "@/lib/env";
import { listSigninEvents, logSafetyAudit, maskEmail } from "@/lib/safety/login-events";

export const metadata: Metadata = { title: "Safety audit" };
export const dynamic = "force-dynamic";

const WHEN = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "2-digit",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});

/**
 * Owner-only sign-in log.
 *
 * This answers "a student was harassed near the ground at 9:40 — who signed in
 * close to there just before?" It does not answer "where is this person now":
 * there is no current-location column, only the fix taken at sign-in.
 *
 * Every view writes a row in `safety_audit_log`, before any data is read.
 * Email is masked by default — enough to confirm an identity, not enough to
 * become a directory if the screen is photographed.
 */
export default async function SafetyAuditPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const session = await requireEligibleUser();
  if (!isOwnerEmail(session.user.email)) notFound();

  const { q } = await searchParams;
  const search = (q ?? "").slice(0, 80);

  await logSafetyAudit({
    actorId: session.user.id,
    action: "view_signin_log",
    detail: search ? `search:${search.slice(0, 40)}` : undefined,
  });

  const rows = await listSigninEvents(search);

  return (
    <div className="flex flex-col gap-4 px-4 pt-3 pb-8">
      <header className="flex items-center gap-2">
        <Link
          href="/settings"
          aria-label="Back to profile"
          className="text-muted active:bg-raised -ml-2 inline-flex size-10 items-center justify-center rounded-full"
        >
          <ChevronLeft size={20} strokeWidth={1.8} aria-hidden />
        </Link>
        <h1 className="text-lg font-bold">Safety audit</h1>
      </header>

      <p className="text-muted text-[12px] leading-relaxed">
        Last 100 sign-ins. Coordinates are the one fix saved at sign-in, never live
        tracking. This page records each visit in its own audit trail.
      </p>

      <form action="/settings/safety-audit" className="flex gap-2">
        <input
          name="q"
          defaultValue={search}
          placeholder="Search by email"
          className="bg-surface text-ink border-line h-11 min-w-0 flex-1 rounded-xl border px-3 text-sm"
        />
        <button
          type="submit"
          className="bg-accent text-canvas h-11 rounded-xl px-4 text-sm font-semibold"
        >
          Search
        </button>
      </form>

      {rows.length === 0 ? (
        <p className="text-muted bg-surface rounded-2xl border border-white/10 p-4 text-sm">
          No sign-ins logged yet.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {rows.map((row) => (
            <li
              key={row.id}
              className="bg-surface flex flex-col gap-1 rounded-2xl border border-white/10 p-3"
            >
              <div className="flex items-baseline justify-between gap-3">
                <span className="truncate text-[13px] font-semibold">
                  {row.name || "—"}
                </span>
                <span className="text-muted shrink-0 text-[11px]">
                  {WHEN.format(new Date(row.createdAt))}
                </span>
              </div>
              <span className="text-muted truncate text-[11px]">
                {maskEmail(row.email)}
              </span>
              <span className="text-disabled text-[11px]">
                {row.device ?? "Unknown device"}
                {row.city ? ` · ${row.city}` : ""}
                {row.country ? `, ${row.country}` : ""}
              </span>
              {row.lat !== null && row.lng !== null ? (
                <a
                  href={`https://www.openstreetmap.org/?mlat=${row.lat}&mlon=${row.lng}#map=16/${row.lat}/${row.lng}`}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="text-accent text-[11px] underline underline-offset-2"
                >
                  {row.lat.toFixed(5)}, {row.lng.toFixed(5)}
                  {row.accuracy ? ` · ±${Math.round(row.accuracy)} m` : ""} · open map
                </a>
              ) : (
                <span className="text-disabled text-[11px]">location unavailable</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
