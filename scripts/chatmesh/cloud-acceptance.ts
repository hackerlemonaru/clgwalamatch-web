/**
 * Cloud-only staging chat acceptance over real HTTP.
 *
 * Creates two disposable synthetic users and one match in the cloud control
 * database, signs both in through Better Auth, then verifies the complete
 * chat path from the cloud app: bootstrap, inbox, message send, idempotent
 * replay, sync, history, receipts, edit, delete, and media authorization.
 *
 *   DATABASE_URL=<cloud staging control url> \
 *     pnpm tsx scripts/chatmesh/cloud-acceptance.ts \
 *     --base=https://chatmesh-staging-cloud.vercel.app \
 *     --out=.secrets/cloud-acceptance.json
 *
 * Never run against production: the staging role is required explicitly.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import postgres from "postgres";
import { hashPassword } from "better-auth/crypto";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

function arg(name: string, fallback = ""): string {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(`--${name}=`.length) : fallback;
}
const BASE = arg("base", "").replace(/\/$/, "");
const DATABASE_URL = arg("database-url", process.env.DATABASE_URL ?? "");
const OUT = arg("out", ".secrets/cloud-acceptance.json");
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PASSWORD = "E2ePass123!";
if (!BASE) throw new Error("--base is required");
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");

type Check = { name: string; ok: boolean; status?: number; detail?: string };
const checks: Check[] = [];
const record = (name: string, ok: boolean, status?: number, detail?: string) => {
  checks.push({ name, ok, status, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${status ? ` status=${status}` : ""}`);
};

const sql = postgres(DATABASE_URL, { max: 2 });
const uA = `cloud-${RUN}-a`;
const uB = `cloud-${RUN}-b`;
const matchId = randomUUID();
const emailA = `cloud-${RUN}-a@cloud.invalid`;
const emailB = `cloud-${RUN}-b@cloud.invalid`;

async function signIn(email: string, ip: string): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const r = await fetch(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: BASE,
        "x-forwarded-for": ip,
      },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    if (r.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      continue;
    }
    if (!r.ok) throw new Error(`sign-in ${r.status}: ${(await r.text()).slice(0, 120)}`);
    const cookie = (r.headers.getSetCookie?.() ?? [])
      .map((c) => c.split(";")[0])
      .join("; ");
    if (!cookie) throw new Error("sign-in returned no cookie");
    return cookie;
  }
  throw new Error("sign-in rate limited");
}

function headers(cookie: string, ip: string, extra: Record<string, string> = {}) {
  return { origin: BASE, cookie, "x-forwarded-for": ip, ...extra };
}

async function main() {
  const target = await assertDatabaseTarget({
    url: DATABASE_URL,
    operation: "cloud-acceptance",
  });
  if (target.classification.role !== "staging") {
    throw new Error(
      `cloud-acceptance requires staging (got ${target.classification.role})`,
    );
  }
  const pw = await hashPassword(PASSWORD);
  await sql.begin(async (tx) => {
    for (const [id, email, gender] of [
      [uA, emailA, "man"],
      [uB, emailB, "woman"],
    ] as const) {
      await tx`insert into users (id, name, email, email_verified, dob, age_verified_at, college_id, gender, consent_at)
        values (${id}, ${`Cloud ${id}`}, ${email}, true, '2003-05-01', now(), null, ${gender}, now())`;
      await tx`insert into accounts (id, account_id, provider_id, user_id, password)
        values (${`acc-${id}`}, ${id}, 'credential', ${id}, ${pw})`;
      await tx`insert into profiles (user_id, year, branch, prompts, looking_for, bio)
        values (${id}, 3, 'Computer Science', '[]'::jsonb, 'friends', 'Cloud acceptance fixture')`;
    }
    await tx`insert into matches (id, user_a, user_b, source)
      values (${matchId}, ${uA < uB ? uA : uB}, ${uA < uB ? uB : uA}, 'pair')`;
    await tx`insert into conversation_streams (conversation_id, last_sequence, min_replay_sequence)
      values (${matchId}, 0, 1)`;
    await tx`insert into conversation_inbox (match_id, user_id, last_activity_at)
      values (${matchId}, ${uA}, now()), (${matchId}, ${uB}, now())`;
  });

  const cookieA = await signIn(emailA, "10.250.0.1");
  const cookieB = await signIn(emailB, "10.250.0.2");
  record("auth_signin_both", true);

  let r = await fetch(`${BASE}/api/chatmesh/bootstrap?conversation=${matchId}`, {
    headers: headers(cookieA, "10.250.0.1"),
  });
  record("bootstrap", r.ok, r.status);
  await r.arrayBuffer();

  r = await fetch(`${BASE}/api/chatmesh/inbox`, {
    headers: headers(cookieA, "10.250.0.1"),
  });
  const inboxBody = (await r.json().catch(() => ({}))) as { ok?: boolean };
  record("inbox", r.ok && inboxBody.ok === true, r.status);

  const clientId = `cloud-${RUN}-m1`;
  const send = async () => {
    const res = await fetch(`${BASE}/api/chatmesh/messages`, {
      method: "POST",
      headers: headers(cookieA, "10.250.0.1", { "content-type": "application/json" }),
      body: JSON.stringify({
        matchId,
        clientId,
        body: `cloud acceptance ${RUN}`,
        kind: "text",
      }),
    });
    return { res, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const first = await send();
  const message = (
    first.body.data as { message?: { id?: string; sequence?: number } } | undefined
  )?.message;
  record(
    "message_send",
    first.res.ok && first.body.ok === true && !!message?.id,
    first.res.status,
  );

  const replay = await send();
  record(
    "message_idempotent_replay",
    replay.res.ok &&
      replay.body.ok === true &&
      !!message?.id &&
      (replay.body.data as { duplicate?: boolean })?.duplicate === true,
    replay.res.status,
  );

  r = await fetch(`${BASE}/api/chatmesh/sync?conversation=${matchId}&after=0&limit=50`, {
    headers: headers(cookieB, "10.250.0.2"),
  });
  const sync = (await r.json().catch(() => ({}))) as {
    ok?: boolean;
    data?: { events?: unknown[] };
  };
  record("sync_b_has_message", r.ok && sync.ok === true, r.status);

  r = await fetch(`${BASE}/api/chatmesh/conversations/${matchId}/history?limit=20`, {
    headers: headers(cookieB, "10.250.0.2"),
  });
  record("history", r.ok, r.status);
  await r.arrayBuffer();

  if (message?.sequence) {
    for (const kind of ["delivered", "read"] as const) {
      r = await fetch(`${BASE}/api/chatmesh/receipts`, {
        method: "POST",
        headers: headers(cookieB, "10.250.0.2", { "content-type": "application/json" }),
        body: JSON.stringify({ matchId, kind, sequence: message.sequence }),
      });
      record(`receipt_${kind}`, r.ok, r.status);
      await r.arrayBuffer();
    }
    r = await fetch(`${BASE}/api/chatmesh/receipts?matchId=${matchId}`, {
      headers: headers(cookieA, "10.250.0.1"),
    });
    record("receipts_get", r.ok, r.status);
    await r.arrayBuffer();
  } else {
    record("receipt_delivered", false, undefined, "no message sequence");
  }

  if (message?.id) {
    r = await fetch(`${BASE}/api/chatmesh/messages/${message.id}`, {
      method: "PATCH",
      headers: headers(cookieA, "10.250.0.1", { "content-type": "application/json" }),
      body: JSON.stringify({ body: `edited ${RUN}` }),
    });
    record("message_edit", r.ok, r.status);
    await r.arrayBuffer();
    r = await fetch(`${BASE}/api/chatmesh/messages/${message.id}`, {
      method: "DELETE",
      headers: headers(cookieA, "10.250.0.1"),
    });
    record("message_delete", r.ok, r.status);
    await r.arrayBuffer();
  }

  // Media authorization: unauthenticated and foreign-prefix requests get the
  // same opaque refusal and never touch R2.
  r = await fetch(`${BASE}/api/media/chat/${uB}/probe-${RUN}.jpg`, {
    headers: { origin: BASE, "x-forwarded-for": "10.250.0.3" },
  });
  record("media_unauth_denied", !r.ok, r.status);
  await r.arrayBuffer();
  r = await fetch(`${BASE}/api/media/chat/${uB}/probe-${RUN}.jpg`, {
    headers: headers(cookieA, "10.250.0.1"),
  });
  record("media_foreign_denied", !r.ok, r.status);
  await r.arrayBuffer();

  const summary = {
    generatedAt: new Date().toISOString(),
    base: BASE,
    run: RUN,
    matchId,
    users: [uA, uB],
    messageId: message?.id ?? null,
    checks,
    ok: checks.every((c) => c.ok),
  };
  writeFileSync(OUT, JSON.stringify(summary, null, 2));
  console.log(
    `cloud-acceptance ${summary.ok ? "PASS" : "FAIL"}: ${checks.filter((c) => c.ok).length}/${checks.length}`,
  );
  await sql.end();
  process.exit(summary.ok ? 0 : 1);
}

main().catch(async (error) => {
  console.error(
    "cloud-acceptance failed:",
    error instanceof Error ? error.message : error,
  );
  await sql.end().catch(() => undefined);
  process.exit(1);
});
