import { sql } from "drizzle-orm";
import Link from "next/link";
import { getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { getDb } from "@/lib/db";
import { Empty, Panel, formatDate } from "../_ui";
import { UserRowActions } from "./user-row-actions";

export const dynamic = "force-dynamic";

type Row = {
  id: string;
  name: string;
  email: string;
  college: string | null;
  branch: string | null;
  year: number | null;
  gender: string | null;
  age: number | null;
  status: "active" | "frozen" | "banned";
  suspect: boolean;
  verified: boolean;
  joined: Date;
  last_city: string | null;
  matches: number;
  sent: number;
};

export default async function AdminUsers({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    status?: string;
    gender?: string;
    group?: string;
    page?: string;
  }>;
}) {
  const session = await getAdminSession();
  if (!session) return null;

  const params = await searchParams;
  const q = (params.q ?? "").trim();
  const status = params.status ?? "";
  const gender = params.gender ?? "";
  const grouped = params.group === "1";
  const page = Math.max(0, Number(params.page ?? 0) || 0);
  const db = getDb();

  await writeAdminAudit({
    adminEmail: session.user.email,
    action: "user_view",
    details: { q, status, grouped },
  });

  if (grouped) {
    const rows = (await db.execute(sql`
      select coalesce(p.branch, 'Not set') as branch,
             coalesce(p.year::text, '—') as year,
             count(u.id)::int as n
      from users u left join profiles p on p.user_id = u.id
      where u.deleted_at is null
      group by p.branch, p.year
      order by n desc
      limit 200
    `)) as unknown as { branch: string; year: string; n: number }[];

    return (
      <div className="flex flex-col gap-3">
        <Header q={q} status={status} grouped />
        <Panel title={`Branch × year · ${rows.length} groups`}>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12px]">
              <thead className="text-[10px] tracking-[0.12em] text-[var(--color-muted)] uppercase">
                <tr>
                  <th className="py-1.5">Branch</th>
                  <th>Year</th>
                  <th className="text-right">Students</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={`${row.branch}-${row.year}`}
                    className="border-t border-[var(--color-line)]"
                  >
                    <td className="py-1.5">{row.branch}</td>
                    <td className="text-[var(--color-muted)]">{row.year}</td>
                    <td className="text-right font-bold tabular-nums">{row.n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
    );
  }

  const filters = [
    q
      ? sql`(u.name ilike ${`%${q}%`} or u.email ilike ${`%${q}%`} or c.name ilike ${`%${q}%`})`
      : sql`true`,
    status === "active" || status === "frozen" || status === "banned"
      ? sql`u.account_status = ${status}`
      : sql`true`,
    gender === "woman" || gender === "man" || gender === "other"
      ? sql`u.gender = ${gender}`
      : sql`true`,
  ];

  const rows = (await db.execute(sql`
    select u.id, u.name, u.email,
           c.name as college,
           p.branch, p.year, u.gender,
           date_part('year', age(u.dob))::int as age,
           u.account_status as status,
           coalesce(p.suspect, false) as suspect,
           (u.age_verified_at is not null) as verified,
           u.created_at as joined,
           (select le.approx_city from login_events le
             where le.user_id = u.id and le.approx_city is not null
             order by le.created_at desc limit 1) as last_city,
           (select count(*)::int from matches m
             where m.user_a = u.id or m.user_b = u.id) as matches,
           (select count(*)::int from messages ms
             where ms.sender = u.id and ms.deleted_at is null) as sent
    from users u
    left join colleges c on c.id = u.college_id
    left join profiles p on p.user_id = u.id
    where u.deleted_at is null and ${sql.join(filters, sql` and `)}
    order by u.created_at desc
    limit 50 offset ${page * 50}
  `)) as unknown as Row[];

  return (
    <div className="flex flex-col gap-3">
      <Header q={q} status={status} grouped={false} />

      <form className="flex flex-wrap items-center gap-2" action="/admin/users">
        <input
          name="q"
          defaultValue={q}
          placeholder="Search email, name or college"
          className="h-9 min-w-[220px] flex-1 rounded-xl border border-[var(--color-line)] bg-[var(--color-surface)] px-3 text-[12px] focus:outline-none"
        />
        <select
          name="status"
          defaultValue={status}
          className="h-9 rounded-xl border border-[var(--color-line)] bg-[var(--color-surface)] px-2 text-[12px]"
        >
          <option value="">Any status</option>
          <option value="active">Active</option>
          <option value="frozen">Frozen</option>
          <option value="banned">Banned</option>
        </select>
        <select
          name="gender"
          defaultValue={gender}
          className="h-9 rounded-xl border border-[var(--color-line)] bg-[var(--color-surface)] px-2 text-[12px]"
        >
          <option value="">Any gender</option>
          <option value="woman">Women</option>
          <option value="man">Men</option>
          <option value="other">Other</option>
        </select>
        <button
          type="submit"
          className="h-9 rounded-xl bg-[var(--color-accent)] px-4 text-[12px] font-bold text-[var(--color-canvas)]"
        >
          Filter
        </button>
        <Link
          href={`/admin/users?group=1${q ? `&q=${encodeURIComponent(q)}` : ""}`}
          className="h-9 rounded-xl border border-[var(--color-line)] px-3 text-[12px] leading-9 font-semibold"
        >
          Branch × year
        </Link>
      </form>

      <Panel title={`Users · ${rows.length} on this page`}>
        {rows.length === 0 ? (
          <Empty>No users match that filter.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-left text-[12px]">
              <thead className="text-[10px] tracking-[0.12em] text-[var(--color-muted)] uppercase">
                <tr>
                  <th className="py-2">Email</th>
                  <th>College</th>
                  <th>Branch / year</th>
                  <th>Gender</th>
                  <th>Age</th>
                  <th>Joined</th>
                  <th>Last city</th>
                  <th className="text-right">Matches</th>
                  <th className="text-right">Sent</th>
                  <th>Status</th>
                  <th>Flag</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} className="border-t border-[var(--color-line)]">
                    <td className="py-2">
                      <div className="font-semibold">{row.name}</div>
                      <div className="text-[11px] text-[var(--color-muted)]">
                        {row.email}
                      </div>
                    </td>
                    <td className="max-w-[170px] truncate" title={row.college ?? ""}>
                      {row.college ?? "—"}
                    </td>
                    <td className="text-[var(--color-muted)]">
                      {[row.branch, row.year].filter(Boolean).join(" · ") || "—"}
                    </td>
                    <td className="capitalize">{row.gender ?? "Not set"}</td>
                    <td className="tabular-nums">{row.age ?? "—"}</td>
                    <td className="text-[var(--color-muted)]">
                      {formatDate(row.joined)}
                    </td>
                    <td className="text-[var(--color-muted)]">{row.last_city ?? "—"}</td>
                    <td className="text-right tabular-nums">{row.matches}</td>
                    <td className="text-right tabular-nums">{row.sent}</td>
                    <td>
                      <span
                        className={[
                          "rounded-full px-2 py-0.5 text-[10px] font-bold capitalize",
                          row.status === "active"
                            ? "bg-[var(--color-success)]/12 text-[var(--color-success)]"
                            : row.status === "frozen"
                              ? "bg-[var(--color-warning)]/12 text-[var(--color-warning)]"
                              : "bg-[var(--color-danger)]/12 text-[var(--color-danger)]",
                        ].join(" ")}
                      >
                        {row.status}
                      </span>
                    </td>
                    <td>
                      {row.suspect ? (
                        <span className="text-[10px] font-bold text-[var(--color-warning)]">
                          suspect
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="text-right">
                      <UserRowActions
                        userId={row.id}
                        email={row.email}
                        status={row.status}
                        suspect={row.suspect}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="flex items-center justify-between text-[12px]">
        <Link
          href={`/admin/users?q=${encodeURIComponent(q)}&status=${status}&gender=${gender}&page=${Math.max(0, page - 1)}`}
          aria-disabled={page === 0}
          className={page === 0 ? "pointer-events-none opacity-40" : "underline"}
        >
          ← Previous
        </Link>
        <span className="text-[var(--color-muted)]">Page {page + 1}</span>
        <Link
          href={`/admin/users?q=${encodeURIComponent(q)}&status=${status}&gender=${gender}&page=${page + 1}`}
          className={rows.length < 50 ? "pointer-events-none opacity-40" : "underline"}
        >
          Next →
        </Link>
      </div>
    </div>
  );
}

function Header({ q, status, grouped }: { q: string; status: string; grouped: boolean }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-2">
      <div>
        <h1 className="text-2xl">Users</h1>
        <p className="mt-1 text-[12px] text-[var(--color-muted)]">
          {q ? `Filtered by “${q}”` : "Newest first"} · {status || "any status"}
        </p>
      </div>
      {grouped ? (
        <Link href="/admin/users" className="text-[12px] underline">
          Back to table
        </Link>
      ) : null}
    </div>
  );
}
