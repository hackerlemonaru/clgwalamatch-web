import { asc, eq, sql } from "drizzle-orm";
import { adminApiGuard, adminRequestIp, getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { getDb } from "@/lib/db";
import { messages, users } from "@/lib/db/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 5000;

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function boundedInt(raw: string | null, fallback: number, max: number): number {
  const parsed = raw === null ? NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.min(max, Math.floor(parsed));
}

/**
 * Admin-gated, audited CSV downloads: `?kind=chats&match=` or `?kind=users`.
 * Bounded: `limit` (max 5000, default 1000) and `offset`. The old version
 * streamed every row in one unbounded query; `X-Result-Truncated` tells the
 * caller to fetch the next page when more rows exist.
 */
export async function GET(request: Request) {
  const blocked = await adminApiGuard(request);
  if (blocked) return blocked;

  const session = await getAdminSession();
  if (!session) return new Response("Not found", { status: 404 });

  const url = new URL(request.url);
  const kind = url.searchParams.get("kind");
  const matchId = url.searchParams.get("match");
  const limit = boundedInt(url.searchParams.get("limit"), DEFAULT_LIMIT, MAX_LIMIT);
  const offset = boundedInt(url.searchParams.get("offset"), 0, Number.MAX_SAFE_INTEGER);
  const db = getDb();

  const csvHeaders = (filename: string, truncated: boolean) => ({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
    "X-Result-Truncated": truncated ? "true" : "false",
  });

  if (kind === "chats" && matchId) {
    if (!/^[0-9a-f-]{36}$/i.test(matchId)) {
      return new Response("Not found", { status: 404 });
    }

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
      .orderBy(asc(messages.createdAt), asc(messages.id))
      .limit(limit + 1)
      .offset(offset);

    const truncated = rows.length > limit;
    const page = truncated ? rows.slice(0, limit) : rows;

    await writeAdminAudit({
      adminEmail: session.user.email,
      action: "export_chats",
      details: { matchId, rows: page.length, offset, truncated },
      ip: adminRequestIp(request),
    });

    const csv = [
      "created_at,sender_email,kind,body,edited_at,deleted_at",
      ...page.map((row) =>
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
      headers: csvHeaders(`chat-${matchId}.csv`, truncated),
    });
  }

  if (kind === "users") {
    const totalRow = await db.select({ count: sql<number>`count(*)::int` }).from(users);
    const total = Number(totalRow[0]?.count ?? 0);

    const rows = await db
      .select({
        email: users.email,
        name: users.name,
        createdAt: users.createdAt,
        status: users.accountStatus,
      })
      .from(users)
      .orderBy(asc(users.createdAt), asc(users.id))
      .limit(limit + 1)
      .offset(offset);

    const truncated = rows.length > limit || offset + rows.length < total;
    const page = truncated ? rows.slice(0, limit) : rows;

    await writeAdminAudit({
      adminEmail: session.user.email,
      action: "export_aggregate",
      details: { rows: page.length, offset, truncated },
      ip: adminRequestIp(request),
    });

    const csv = [
      "email,name,joined,status",
      ...page.map((row) =>
        [row.email, row.name, row.createdAt.toISOString(), row.status]
          .map(csvCell)
          .join(","),
      ),
    ].join("\n");

    return new Response(csv, { headers: csvHeaders("users.csv", truncated) });
  }

  return new Response("Not found", { status: 404 });
}
