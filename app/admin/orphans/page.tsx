import { desc, eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { mediaOrphans, users } from "@/lib/db/schema";
import { OrphanActions } from "./orphan-actions";

export const dynamic = "force-dynamic";

export default async function OrphansPage() {
  const rows = await getDb()
    .select({
      id: mediaOrphans.id,
      key: mediaOrphans.objectKey,
      reason: mediaOrphans.reason,
      createdAt: mediaOrphans.createdAt,
      userName: users.name,
    })
    .from(mediaOrphans)
    .leftJoin(users, eq(users.id, mediaOrphans.userId))
    .orderBy(desc(mediaOrphans.createdAt))
    .limit(200);

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-lg font-bold">Media orphans</h1>
        <p className="text-[12px] text-[var(--color-muted)]">
          Bucket objects whose delete failed after a replace or removal. Retry once
          storage is healthy — each retry is audited.
        </p>
      </div>

      <div className="overflow-x-auto rounded-2xl border border-[var(--color-line)]">
        <table className="w-full min-w-[680px] text-left text-[12px]">
          <thead className="bg-[var(--color-raised)] text-[10px] tracking-wide text-[var(--color-muted)] uppercase">
            <tr>
              <th className="px-3 py-2">Object key</th>
              <th className="px-3 py-2">Owner</th>
              <th className="px-3 py-2">Why</th>
              <th className="px-3 py-2">When</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td
                  colSpan={5}
                  className="px-3 py-8 text-center text-[var(--color-muted)]"
                >
                  Nothing orphaned. Every replaced object was deleted cleanly.
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr key={row.id} className="border-t border-[var(--color-line)]">
                  <td className="max-w-[260px] truncate px-3 py-2 font-mono text-[11px]">
                    {row.key}
                  </td>
                  <td className="px-3 py-2">{row.userName ?? "—"}</td>
                  <td className="max-w-[240px] truncate px-3 py-2 text-[var(--color-muted)]">
                    {row.reason}
                  </td>
                  <td className="px-3 py-2 text-[var(--color-muted)]">
                    {row.createdAt.toISOString().slice(0, 16).replace("T", " ")}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <OrphanActions orphanId={row.id} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
