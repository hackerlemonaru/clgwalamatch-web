import { sql } from "drizzle-orm";
import { getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { getDb } from "@/lib/db";
import { Bars, Panel, Stat } from "./_ui";

export const dynamic = "force-dynamic";

type TotalRow = {
  users: number;
  signups_7: number;
  signups_30: number;
  matches: number;
  messages: number;
  calls: number;
  active_1: number;
  active_7: number;
  suspects: number;
};

export default async function AdminHome() {
  const session = await getAdminSession();
  if (!session) return null;

  const db = getDb();

  const [totalsResult, callSplit, perCollege, perMetro, daily, recentAudit] =
    await Promise.all([
      db.execute(sql`
        select
          (select count(*)::int from users where deleted_at is null) as users,
          (select count(*)::int from users where deleted_at is null and created_at > now() - interval '7 days') as signups_7,
          (select count(*)::int from users where deleted_at is null and created_at > now() - interval '30 days') as signups_30,
          (select count(*)::int from matches) as matches,
          (select count(*)::int from messages where deleted_at is null) as messages,
          (select count(*)::int from calls) as calls,
          (select count(distinct user_id)::int from login_events where created_at > now() - interval '1 day') as active_1,
          (select count(distinct user_id)::int from login_events where created_at > now() - interval '7 days') as active_7,
          (select count(*)::int from profiles where suspect = true) as suspects
      `),
      db.execute(sql`
        select status, kind, count(*)::int as n
        from calls group by status, kind order by n desc
      `),
      db.execute(sql`
        select c.name, c.city, count(u.id)::int as n
        from colleges c left join users u on u.college_id = c.id and u.deleted_at is null
        group by c.id, c.name, c.city order by n desc, c.name limit 12
      `),
      db.execute(sql`
        select coalesce(c.metro, 'Other') as metro, count(u.id)::int as n
        from users u left join colleges c on c.id = u.college_id
        where u.deleted_at is null
        group by 1 order by n desc limit 12
      `),
      db.execute(sql`
        select to_char(d.day, 'DD Mon') as label, count(u.id)::int as n
        from generate_series(current_date - interval '13 days', current_date, interval '1 day') as d(day)
        left join users u on u.created_at::date = d.day::date and u.deleted_at is null
        group by d.day order by d.day
      `),
      db.execute(sql`
        select admin_email, action, created_at from admin_audit_log
        order by created_at desc limit 8
      `),
    ]);

  const totals = (totalsResult[0] ?? {}) as unknown as TotalRow;
  const calls = callSplit as unknown as { status: string; kind: string; n: number }[];
  const colleges = perCollege as unknown as { name: string; city: string; n: number }[];
  const metros = perMetro as unknown as { metro: string; n: number }[];
  const days = daily as unknown as { label: string; n: number }[];
  const audit = recentAudit as unknown as {
    admin_email: string;
    action: string;
    created_at: Date;
  }[];

  await writeAdminAudit({
    adminEmail: session.user.email,
    action: "admin_view",
    details: { surface: "overview" },
  });

  const statusOrder = ["ringing", "active", "ended", "declined", "missed"];
  const byStatus = statusOrder.map((status) => ({
    status,
    n: calls.filter((row) => row.status === status).reduce((sum, row) => sum + row.n, 0),
  }));
  const byKind = ["voice", "video"].map((kind) => ({
    kind,
    n: calls.filter((row) => row.kind === kind).reduce((sum, row) => sum + row.n, 0),
  }));

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-2xl">Overview</h1>
        <p className="mt-1 text-[12px] text-[var(--color-muted)]">
          Everything below is read server-side under the admin allowlist.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat
          label="Users"
          value={totals.users ?? 0}
          note={`${totals.signups_7 ?? 0} joined in 7d`}
        />
        <Stat label="Signups / 30d" value={totals.signups_30 ?? 0} note="Not deleted" />
        <Stat label="Matches" value={totals.matches ?? 0} />
        <Stat label="Messages" value={totals.messages ?? 0} note="Excludes deleted" />
        <Stat label="Calls" value={totals.calls ?? 0} />
        <Stat
          label="Active today"
          value={totals.active_1 ?? 0}
          note={`${totals.active_7 ?? 0} in 7d`}
        />
        <Stat label="Suspect queue" value={totals.suspects ?? 0} />
        <Stat
          label="Calls by kind"
          value={byKind.map((row) => `${row.kind} ${row.n}`).join(" · ")}
        />
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <Panel title="Signups · last 14 days">
          <Bars data={days.map((day) => ({ label: day.label, value: day.n }))} />
          <div className="mt-2 flex justify-between text-[10px] text-[var(--color-muted)]">
            <span>{days[0]?.label ?? ""}</span>
            <span>{days.at(-1)?.label ?? ""}</span>
          </div>
        </Panel>

        <Panel title="Calls by status">
          <ul className="flex flex-col gap-1.5">
            {byStatus.map((row) => (
              <li
                key={row.status}
                className="flex items-center justify-between text-[12px]"
              >
                <span className="text-[var(--color-muted)] capitalize">{row.status}</span>
                <span className="font-bold tabular-nums">{row.n}</span>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel title="Signups by college">
          {colleges.length === 0 ? (
            <p className="text-[12px] text-[var(--color-muted)]">No users yet.</p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {colleges.map((row) => (
                <li
                  key={`${row.name}-${row.city}`}
                  className="flex items-center justify-between gap-2 text-[12px]"
                >
                  <span className="truncate">
                    {row.name}{" "}
                    <span className="text-[var(--color-muted)]">· {row.city}</span>
                  </span>
                  <span className="shrink-0 font-bold tabular-nums">{row.n}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Signups by metro">
          <ul className="flex flex-col gap-1.5">
            {metros.map((row) => (
              <li
                key={row.metro}
                className="flex items-center justify-between text-[12px]"
              >
                <span>{row.metro}</span>
                <span className="font-bold tabular-nums">{row.n}</span>
              </li>
            ))}
          </ul>
        </Panel>
      </div>

      <Panel title="Latest admin actions">
        {audit.length === 0 ? (
          <p className="text-[12px] text-[var(--color-muted)]">Nothing logged yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-[var(--color-line)]">
            {audit.map((row, index) => (
              <li
                key={`${row.created_at}-${index}`}
                className="flex items-center justify-between gap-2 py-1.5 text-[12px]"
              >
                <span className="truncate">
                  <span className="font-semibold">{row.action}</span>{" "}
                  <span className="text-[var(--color-muted)]">{row.admin_email}</span>
                </span>
                <span className="shrink-0 text-[10px] text-[var(--color-muted)]">
                  {new Date(row.created_at).toLocaleString("en-IN")}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
