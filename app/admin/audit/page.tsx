import { sql } from "drizzle-orm";
import Link from "next/link";
import { getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { getDb } from "@/lib/db";
import { Empty, Panel } from "../_ui";

export const dynamic = "force-dynamic";

type Row = {
  id: string;
  created_at: Date;
  admin_email: string;
  action: string;
  target_email: string | null;
  details: Record<string, unknown>;
};

export default async function AdminAuditPage({
  searchParams,
}: {
  searchParams: Promise<{ action?: string; page?: string }>;
}) {
  const session = await getAdminSession();
  if (!session) return null;

  const params = await searchParams;
  const action = (params.action ?? "").trim();
  const page = Math.max(0, Number(params.page ?? 0) || 0);

  const filters = [action ? sql`a.action = ${action}` : sql`true`];

  const rows = (await getDb().execute(sql`
    select a.id, a.created_at, a.admin_email, a.action, a.details,
           u.email as target_email
    from admin_audit_log a
    left join users u on u.id = a.target_user_id
    where ${sql.join(filters, sql` and `)}
    order by a.created_at desc
    limit 100 offset ${page * 100}
  `)) as unknown as Row[];

  const actions = (await getDb().execute(sql`
    select distinct action from admin_audit_log order by action
  `)) as unknown as { action: string }[];

  await writeAdminAudit({
    adminEmail: session.user.email,
    action: "audit_view",
    details: { action },
  });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl">Audit</h1>
          <p className="mt-1 text-[12px] text-[var(--color-muted)]">
            Who did what, when. Append-only; the retention job never purges this table.
          </p>
        </div>
        <form action="/admin/audit" className="flex gap-2">
          <select
            name="action"
            defaultValue={action}
            className="h-9 rounded-xl border border-[var(--color-line)] bg-[var(--color-surface)] px-2 text-[12px]"
          >
            <option value="">All actions</option>
            {actions.map((row) => (
              <option key={row.action} value={row.action}>
                {row.action}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="h-9 rounded-xl bg-[var(--color-accent)] px-3 text-[12px] font-bold text-[var(--color-canvas)]"
          >
            Filter
          </button>
        </form>
      </div>

      <Panel>
        {rows.length === 0 ? (
          <Empty>No audit rows yet.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-left text-[12px]">
              <thead className="text-[10px] tracking-[0.12em] text-[var(--color-muted)] uppercase">
                <tr>
                  <th className="py-2">When</th>
                  <th>Admin</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={row.id}
                    className="border-t border-[var(--color-line)] align-top"
                  >
                    <td className="py-2 whitespace-nowrap text-[var(--color-muted)]">
                      {new Date(row.created_at).toLocaleString("en-IN")}
                    </td>
                    <td className="text-[var(--color-muted)]">{row.admin_email}</td>
                    <td className="font-semibold">{row.action}</td>
                    <td className="text-[var(--color-muted)]">
                      {row.target_email ?? "—"}
                    </td>
                    <td className="max-w-[360px] text-[11px] break-words text-[var(--color-muted)]">
                      {JSON.stringify(row.details)}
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
          href={`/admin/audit?action=${encodeURIComponent(action)}&page=${Math.max(0, page - 1)}`}
          className={page === 0 ? "pointer-events-none opacity-40" : "underline"}
        >
          ← Previous
        </Link>
        <span className="text-[var(--color-muted)]">Page {page + 1}</span>
        <Link
          href={`/admin/audit?action=${encodeURIComponent(action)}&page=${page + 1}`}
          className={rows.length < 100 ? "pointer-events-none opacity-40" : "underline"}
        >
          Next →
        </Link>
      </div>
    </div>
  );
}
