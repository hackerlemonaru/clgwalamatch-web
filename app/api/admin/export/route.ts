import { desc, eq } from "drizzle-orm";
import { adminApiGuard, adminRequestIp } from "@/lib/admin/access";
import { getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { getDb } from "@/lib/db";
import { messages, users } from "@/lib/db/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

/** Admin-gated, audited downloads. `?kind=chats&match=` or `?kind=users`. */
export async function GET(request: Request) {
  const blocked = await adminApiGuard(request);
  if (blocked) return blocked;

  const session = await getAdminSession();
  if (!session) return new Response("Not found", { status: 404 });

  const url = new URL(request.url);
  const kind = url.searchParams.get("kind");
  const matchId = url.searchParams.get("match");
  const db = getDb();

  if (kind === "chats" && matchId) {
    const rows = await db
      .select({
        createdAt: messages.createdAt,
        senderEmail: users.email,
        kind: messages.kind,
        body: messages.body,
        editedAt: messages.editedAt,
        deletedAt: messages.deletedAt,
      })
      .from(messages)
      .leftJoin(users, eq(users.id, messages.sender))
      .where(eq(messages.matchId, matchId))
      .orderBy(desc(messages.createdAt));

    await writeAdminAudit({
      adminEmail: session.user.email,
      action: "export_chats",
      details: { matchId, rows: rows.length },
      ip: adminRequestIp(request),
    });

    const csv = [
      "created_at,sender_email,kind,body,edited_at,deleted_at",
      ...rows.map((row) =>
        [
          row.createdAt.toISOString(),
          row.senderEmail ?? "",
          row.kind,
          row.body,
          row.editedAt?.toISOString() ?? "",
          row.deletedAt?.toISOString() ?? "",
        ]
          .map(csvCell)
          .join(","),
      ),
    ].join("\n");

    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="chat-${matchId}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  if (kind === "users") {
    const rows = await db
      .select({
        email: users.email,
        name: users.name,
        createdAt: users.createdAt,
        status: users.accountStatus,
      })
      .from(users)
      .orderBy(desc(users.createdAt));

    await writeAdminAudit({
      adminEmail: session.user.email,
      action: "export_aggregate",
      details: { rows: rows.length },
      ip: adminRequestIp(request),
    });

    const csv = [
      "email,name,joined,status",
      ...rows.map((row) =>
        [row.email, row.name, row.createdAt.toISOString(), row.status]
          .map(csvCell)
          .join(","),
      ),
    ].join("\n");

    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="users.csv"',
        "Cache-Control": "no-store",
      },
    });
  }

  return new Response("Not found", { status: 404 });
}
