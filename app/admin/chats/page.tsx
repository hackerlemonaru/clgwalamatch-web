import { sql } from "drizzle-orm";
import Link from "next/link";
import { getAdminSession } from "@/lib/admin/access";
import { writeAdminAudit } from "@/lib/admin/audit";
import { getDb } from "@/lib/db";
import { Empty, Panel, formatDate } from "../_ui";
import { MessageActions } from "./message-actions";

export const dynamic = "force-dynamic";

type MessageRow = {
  id: string;
  body: string;
  kind: string;
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
  sender_name: string;
  sender_email: string;
};

export default async function AdminChats({
  searchParams,
}: {
  searchParams: Promise<{ match?: string; user?: string }>;
}) {
  const session = await getAdminSession();
  if (!session) return null;

  const params = await searchParams;
  const db = getDb();
  let matchId = params.match ?? null;

  if (!matchId && params.user) {
    const found = (await db.execute(sql`
      select id from matches
      where user_a = ${params.user} or user_b = ${params.user}
      order by created_at desc limit 1
    `)) as unknown as { id: string }[];
    matchId = found[0]?.id ?? null;
  }

  if (!matchId) {
    const recent = (await db.execute(sql`
      select m.id, m.created_at, ua.name as a_name, ub.name as b_name
      from matches m
      join users ua on ua.id = m.user_a
      join users ub on ub.id = m.user_b
      order by m.created_at desc limit 50
    `)) as unknown as { id: string; created_at: Date; a_name: string; b_name: string }[];

    return (
      <div className="flex flex-col gap-3">
        <div>
          <h1 className="text-2xl">Chats</h1>
          <p className="mt-1 text-[12px] text-[var(--color-muted)]">
            Pick a conversation. Opening one writes an audit row.
          </p>
        </div>
        <Panel>
          {recent.length === 0 ? (
            <Empty>No matches yet.</Empty>
          ) : (
            <ul className="flex flex-col divide-y divide-[var(--color-line)]">
              {recent.map((row) => (
                <li key={row.id}>
                  <Link
                    href={`/admin/chats?match=${row.id}`}
                    className="flex items-center justify-between gap-3 py-2 text-[12px] hover:underline"
                  >
                    <span className="truncate">
                      {row.a_name} ↔ {row.b_name}
                    </span>
                    <span className="shrink-0 text-[10px] text-[var(--color-muted)]">
                      {formatDate(row.created_at)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    );
  }

  const matchRows = (await db.execute(sql`
    select m.id, m.created_at,
      ua.id as a_id, ua.name as a_name, ua.email as a_email,
      ub.id as b_id, ub.name as b_name, ub.email as b_email
    from matches m
    join users ua on ua.id = m.user_a
    join users ub on ub.id = m.user_b
    where m.id = ${matchId}
    limit 1
  `)) as unknown as {
    id: string;
    created_at: Date;
    a_id: string;
    a_name: string;
    a_email: string;
    b_id: string;
    b_name: string;
    b_email: string;
  }[];

  const match = matchRows[0];
  if (!match) {
    return (
      <Panel>
        <Empty>That match no longer exists.</Empty>
      </Panel>
    );
  }

  const messages = (await db.execute(sql`
    select ms.id, ms.body, ms.kind, ms.created_at, ms.edited_at, ms.deleted_at,
           u.name as sender_name, u.email as sender_email
    from messages ms left join users u on u.id = ms.sender
    where ms.match_id = ${match.id}
    order by ms.created_at asc
    limit 2000
  `)) as unknown as MessageRow[];

  await writeAdminAudit({
    adminEmail: session.user.email,
    action: "chats_view",
    targetUserId: match.a_id,
    details: { matchId: match.id, messages: messages.length },
  });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl">
            {match.a_name} ↔ {match.b_name}
          </h1>
          <p className="mt-1 text-[12px] text-[var(--color-muted)]">
            {formatDate(match.created_at)} · {messages.length} messages · {match.a_email}{" "}
            / {match.b_email}
          </p>
        </div>
        <div className="flex gap-2">
          <a
            href={`/api/admin/export?kind=chats&match=${match.id}`}
            className="rounded-xl border border-[var(--color-line)] px-3 py-2 text-[12px] font-semibold"
          >
            Export CSV
          </a>
          <Link
            href="/admin/chats"
            className="rounded-xl border border-[var(--color-line)] px-3 py-2 text-[12px] font-semibold"
          >
            Back
          </Link>
        </div>
      </div>

      <Panel>
        {messages.length === 0 ? (
          <Empty>No messages in this conversation.</Empty>
        ) : (
          <ul className="flex flex-col gap-2">
            {messages.map((message) => (
              <li
                key={message.id}
                className="rounded-xl border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-[var(--color-muted)]">
                  <span className="font-semibold text-[var(--color-ink)]">
                    {message.sender_name ?? "Deleted user"}{" "}
                    <span className="font-normal text-[var(--color-muted)]">
                      {message.sender_email ?? ""}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    {new Date(message.created_at).toLocaleString("en-IN")}
                    {message.edited_at ? " · edited" : ""}
                    {message.deleted_at ? " · deleted" : ""}
                    <MessageActions messageId={message.id} body={message.body} />
                  </span>
                </div>
                <p className="mt-1 text-[12.5px] whitespace-pre-wrap">
                  {message.kind === "image"
                    ? "[photo]"
                    : message.kind === "audio"
                      ? "[voice note]"
                      : message.body}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
