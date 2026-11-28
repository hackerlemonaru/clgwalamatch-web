import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireEligibleUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { samacharAuditLog } from "@/lib/db/schema";
import { isOwnerEmail } from "@/lib/env";
import { getAuditPosts } from "@/lib/samachar/queries";
import { AuditActions } from "./audit-actions";

export const metadata: Metadata = { title: "Samachar audit" };
export const dynamic = "force-dynamic";

export default async function SamacharAuditPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const session = await requireEligibleUser();
  if (!isOwnerEmail(session.user.email)) notFound();

  const params = await searchParams;
  const search = typeof params.q === "string" ? params.q.slice(0, 50) : "";

  // Every access leaves a row. This is the only place that selects authorship.
  await getDb()
    .insert(samacharAuditLog)
    .values({ actorId: session.user.id, action: "audit_view" });

  const rows = await getAuditPosts(search);

  return (
    <div className="pt-safe flex flex-col gap-4 px-4">
      <header className="flex flex-col gap-1">
        <Link href="/settings" className="text-muted text-[11px] font-semibold">
          ← Profile
        </Link>
        <h1 className="text-2xl">Samachar audit</h1>
        <p className="text-muted text-[12px]">
          Owner only. This view is logged. Poster identity never reaches the wall.
        </p>
      </header>

      <form method="GET" className="flex gap-2">
        <input
          name="q"
          defaultValue={search}
          placeholder="Search by heading"
          className="h-11 flex-1 rounded-full border border-white/10 bg-white/5 px-4 text-[13px] focus:border-[var(--color-accent)]/60 focus:outline-none"
        />
        <button
          type="submit"
          className="accent-gradient text-canvas h-11 rounded-full px-4 text-[12.5px] font-bold"
        >
          Search
        </button>
      </form>

      <p className="text-disabled text-[10.5px] font-bold tracking-[0.12em] uppercase">
        {rows.length} post{rows.length === 1 ? "" : "s"}
      </p>

      <ul className="flex flex-col gap-2">
        {rows.map((row) => (
          <li
            key={row.id}
            className="flex flex-col gap-2 rounded-2xl border border-white/8 bg-[var(--color-surface)] p-3"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-[13px] font-bold">{row.heading}</p>
                <p className="text-disabled text-[9.5px] font-bold tracking-[0.1em] uppercase">
                  {row.section} · {new Date(row.createdAt).toLocaleString("en-IN")}
                  {row.hidden ? " · hidden" : ""}
                </p>
              </div>
              <span className="shrink-0 rounded-full bg-white/6 px-2 py-0.5 text-[9.5px] font-bold">
                {row.posterName ?? "anonymous"}
              </span>
            </div>

            <p className="text-muted truncate text-[11px]">
              {row.posterEmail ?? "poster deleted · anonymous"}
            </p>

            <AuditActions postId={row.id} hidden={row.hidden} posterId={row.posterId} />
          </li>
        ))}
      </ul>
    </div>
  );
}
