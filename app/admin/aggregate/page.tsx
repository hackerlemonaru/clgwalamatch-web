import { sql } from "drizzle-orm";
import { getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { getDb } from "@/lib/db";
import { Panel } from "../_ui";

export const dynamic = "force-dynamic";

type Cell = { branch: string; year: string; n: number };

export default async function AdminAggregate() {
  const session = await getAdminSession();
  if (!session) return null;

  const db = getDb();
  const [cells, colleges, metros, months] = await Promise.all([
    db.execute(sql`
      select coalesce(p.branch, 'Not set') as branch,
             coalesce(p.year::text, '—') as year,
             count(u.id)::int as n
      from users u left join profiles p on p.user_id = u.id
      where u.deleted_at is null
      group by 1, 2 order by 1, 2
    `),
    db.execute(sql`
      select c.name, c.city, count(u.id)::int as n
      from colleges c left join users u on u.college_id = c.id and u.deleted_at is null
      group by c.id, c.name, c.city order by n desc, c.name limit 60
    `),
    db.execute(sql`
      select coalesce(c.metro, 'Other') as metro, count(u.id)::int as n
      from users u left join colleges c on c.id = u.college_id
      where u.deleted_at is null group by 1 order by n desc
    `),
    db.execute(sql`
      select to_char(date_trunc('month', created_at), 'Mon YYYY') as label,
             date_trunc('month', created_at) as month,
             count(*)::int as n
      from users where deleted_at is null
      group by 1, 2 order by 2 desc limit 24
    `),
  ]);

  await writeAdminAudit({
    adminEmail: session.user.email,
    action: "aggregate_view",
  });

  const matrix = cells as unknown as Cell[];
  const years = [...new Set(matrix.map((cell) => cell.year))].sort();
  const branches = [...new Set(matrix.map((cell) => cell.branch))].sort();
  const lookup = new Map(matrix.map((cell) => [`${cell.branch}|${cell.year}`, cell.n]));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl">Aggregate</h1>
          <p className="mt-1 text-[12px] text-[var(--color-muted)]">
            Counts only. No message bodies or dates of birth.
          </p>
        </div>
        <a
          href="/api/admin/export?kind=users"
          className="rounded-xl border border-[var(--color-line)] px-3 py-2 text-[12px] font-semibold"
        >
          Export users CSV
        </a>
      </div>

      <Panel title="Branch × year">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-[12px]">
            <thead className="text-[10px] tracking-[0.12em] text-[var(--color-muted)] uppercase">
              <tr>
                <th className="py-1.5">Branch</th>
                {years.map((year) => (
                  <th key={year} className="text-right">
                    {year === "—" ? "—" : `Year ${year}`}
                  </th>
                ))}
                <th className="text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {branches.map((branch) => {
                const total = years.reduce(
                  (sum, year) => sum + (lookup.get(`${branch}|${year}`) ?? 0),
                  0,
                );
                return (
                  <tr key={branch} className="border-t border-[var(--color-line)]">
                    <td className="py-1.5 font-semibold">{branch}</td>
                    {years.map((year) => (
                      <td key={year} className="text-right tabular-nums">
                        {lookup.get(`${branch}|${year}`) ?? "·"}
                      </td>
                    ))}
                    <td className="text-right font-bold tabular-nums">{total}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>

      <div className="grid gap-3 lg:grid-cols-2">
        <Panel title="By college · top 60">
          <ul className="flex flex-col gap-1">
            {(colleges as unknown as { name: string; city: string; n: number }[]).map(
              (row) => (
                <li
                  key={`${row.name}-${row.city}`}
                  className="flex justify-between gap-2 text-[12px]"
                >
                  <span className="truncate">
                    {row.name}{" "}
                    <span className="text-[var(--color-muted)]">· {row.city}</span>
                  </span>
                  <span className="font-bold tabular-nums">{row.n}</span>
                </li>
              ),
            )}
          </ul>
        </Panel>

        <div className="flex flex-col gap-3">
          <Panel title="By metro">
            <ul className="flex flex-col gap-1">
              {(metros as unknown as { metro: string; n: number }[]).map((row) => (
                <li key={row.metro} className="flex justify-between text-[12px]">
                  <span>{row.metro}</span>
                  <span className="font-bold tabular-nums">{row.n}</span>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel title="By signup month">
            <ul className="flex flex-col gap-1">
              {(months as unknown as { label: string; n: number }[]).map((row) => (
                <li key={row.label} className="flex justify-between text-[12px]">
                  <span>{row.label}</span>
                  <span className="font-bold tabular-nums">{row.n}</span>
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      </div>
    </div>
  );
}
