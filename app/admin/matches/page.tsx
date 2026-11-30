import { sql } from "drizzle-orm";
import Link from "next/link";
import { getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { getDb } from "@/lib/db";
import { Empty, Panel, formatDate } from "../_ui";
import { MatchActions } from "./match-actions";
import { NewMatch } from "./new-match";

export const dynamic = "force-dynamic";

type Row = {
  id: string;
  created_at: Date;
  source: string;
  a_name: string;
  a_email: string;
  a_college: string | null;
  a_branch: string | null;
  a_year: number | null;
  b_name: string;
  b_email: string;
  b_college: string | null;
  b_branch: string | null;
  b_year: number | null;
};

export default async function AdminMatches({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; from?: string; to?: string; seed?: string }>;
}) {
  const session = await getAdminSession();
  if (!session) return null;

  const params = await searchParams;
  const q = (params.q ?? "").trim();
  const from = (params.from ?? "").trim();
  const to = (params.to ?? "").trim();
  const seed = params.seed;

  const filters = [
    q
      ? sql`(ua.name ilike ${`%${q}%`} or ua.email ilike ${`%${q}%`} or ca.name ilike ${`%${q}%`}
          or ub.name ilike ${`%${q}%`} or ub.email ilike ${`%${q}%`} or cb.name ilike ${`%${q}%`})`
      : sql`true`,
    /^\d{4}-\d{2}-\d{2}$/.test(from) ? sql`m.created_at >= ${from}::date` : sql`true`,
    /^\d{4}-\d{2}-\d{2}$/.test(to)
      ? sql`m.created_at < (${to}::date + interval '1 day')`
      : sql`true`,
  ];

  const rows = (await getDb().execute(sql`
    select m.id, m.created_at, m.source,
      ua.name as a_name, ua.email as a_email, ca.name as a_college, pa.branch as a_branch, pa.year as a_year,
      ub.name as b_name, ub.email as b_email, cb.name as b_college, pb.branch as b_branch, pb.year as b_year
    from matches m
    join users ua on ua.id = m.user_a
    join users ub on ub.id = m.user_b
    left join colleges ca on ca.id = ua.college_id
    left join colleges cb on cb.id = ub.college_id
    left join profiles pa on pa.user_id = ua.id
    left join profiles pb on pb.user_id = ub.id
    where ${sql.join(filters, sql` and `)}
    order by m.created_at desc
    limit 100
  `)) as unknown as Row[];

  await writeAdminAudit({
    adminEmail: session.user.email,
    action: "matches_view",
    details: { q, from, to },
  });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl">Matches</h1>
          <p className="mt-1 text-[12px] text-[var(--color-muted)]">
            Newest {rows.length} of the whole table. Creating a pair fires both inboxes.
          </p>
        </div>
        <NewMatch seedId={seed} />
      </div>

      <form className="flex flex-wrap gap-2" action="/admin/matches">
        <input
          name="q"
          defaultValue={q}
          placeholder="Search either person or college"
          className="h-9 min-w-[220px] flex-1 rounded-xl border border-[var(--color-line)] bg-[var(--color-surface)] px-3 text-[12px] focus:outline-none"
        />
        <input
          type="date"
          name="from"
          defaultValue={from}
          aria-label="From date"
          className="h-9 rounded-xl border border-[var(--color-line)] bg-[var(--color-surface)] px-2 text-[12px]"
        />
        <input
          type="date"
          name="to"
          defaultValue={to}
          aria-label="To date"
          className="h-9 rounded-xl border border-[var(--color-line)] bg-[var(--color-surface)] px-2 text-[12px]"
        />
        <button
          type="submit"
          className="h-9 rounded-xl bg-[var(--color-accent)] px-4 text-[12px] font-bold text-[var(--color-canvas)]"
        >
          Filter
        </button>
      </form>

      <Panel>
        {rows.length === 0 ? (
          <Empty>No matches under that filter.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] text-left text-[12px]">
              <thead className="text-[10px] tracking-[0.12em] text-[var(--color-muted)] uppercase">
                <tr>
                  <th className="py-2">Person A</th>
                  <th>Person B</th>
                  <th>Matched</th>
                  <th>Source</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} className="border-t border-[var(--color-line)]">
                    <td className="py-2">
                      <div className="font-semibold">{row.a_name}</div>
                      <div className="text-[10.5px] text-[var(--color-muted)]">
                        {[row.a_college, row.a_branch, row.a_year]
                          .filter(Boolean)
                          .join(" · ") || row.a_email}
                      </div>
                    </td>
                    <td>
                      <div className="font-semibold">{row.b_name}</div>
                      <div className="text-[10.5px] text-[var(--color-muted)]">
                        {[row.b_college, row.b_branch, row.b_year]
                          .filter(Boolean)
                          .join(" · ") || row.b_email}
                      </div>
                    </td>
                    <td className="text-[var(--color-muted)]">
                      {formatDate(row.created_at)}
                    </td>
                    <td>
                      <span
                        className={[
                          "rounded-full px-2 py-0.5 text-[10px] font-bold",
                          row.source === "admin"
                            ? "bg-[var(--color-warning)]/12 text-[var(--color-warning)]"
                            : "bg-[var(--color-raised)] text-[var(--color-muted)]",
                        ].join(" ")}
                      >
                        {row.source}
                      </span>
                    </td>
                    <td>
                      <div className="flex items-center justify-end gap-2">
                        <Link
                          href={`/admin/chats?match=${row.id}`}
                          className="rounded-lg border border-[var(--color-line)] px-2 py-1 text-[10px] font-bold"
                        >
                          Chats
                        </Link>
                        <MatchActions matchId={row.id} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
