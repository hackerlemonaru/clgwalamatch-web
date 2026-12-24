/**
 * Final distinct-user application load harness (B66-B69 follow-up).
 *
 * Creates N synthetic users, credential accounts, profiles and one matched
 * conversation per pair in a loopback database, signs each user in over the
 * real HTTP auth endpoint (distinct X-Forwarded-For for per-IP auth limits),
 * then runs real authenticated HTTP operations against a local app server:
 * session authentication, inbox, message send, offline-queue idempotent
 * replay, sync, history, delivered and read receipts.
 *
 * Usage:
 *   DATABASE_URL=postgres://cwm@127.0.0.1:56432/cwm_final \
 *   npx tsx scripts/chatmesh/final-load.ts --base=http://127.0.0.1:3100 \
 *     --levels=50,100,200,500 --stage-seconds=10 --soak-seconds=0 \
 *     --out=.secrets/final-load.json
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import postgres from "postgres";
import { hashPassword } from "better-auth/crypto";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

function arg(name: string, fallback = ""): string {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(`--${name}=`.length) : fallback;
}
const BASE = arg("base", "http://127.0.0.1:3100");
const DATABASE_URL = arg("database-url", process.env.DATABASE_URL ?? "");
const LEVELS = arg("levels", "50,100,200,500")
  .split(",")
  .map((v) => Number(v.trim()))
  .filter((v) => Number.isInteger(v) && v > 0);
const requestedUsers = Math.max(
  Number(arg("users", "0")) || 0,
  ...LEVELS,
  Number(arg("soak-users", "50")) || 0,
);
// Fixtures are created as matched pairs; round odd concurrency levels up to an
// even fixture count instead of indexing past the user array (B106).
const MAX_USERS = Math.ceil(requestedUsers / 2) * 2;
const STAGE_SECONDS = Number(arg("stage-seconds", "10"));
const SOAK_SECONDS = Number(arg("soak-seconds", "0"));
const SOAK_USERS = Number(arg("soak-users", "50"));
const THINK_MS = Number(arg("think-ms", "300"));
const SOAK_THINK_MS = Number(arg("soak-think-ms", "2500"));
const OUT = arg("out", ".secrets/final-load.json");
// Optional reusable synthetic fixture set (users, cookie sessions, matches).
// Reusing signed-in sessions avoids tripping the production sign-in rate limit
// (10/60s per client IP) for every repeat run and the soak.
const FIXTURES_FILE = arg("fixtures-file", "");
const RUN_ID = `${Date.now().toString(36)}`;
const PASSWORD = "E2ePass123!";
// Optional comma-separated writer database URLs. In DatabaseMesh mode the
// control database does not hold canonical messages; committed messages,
// receipts and inbox rows must be verified on the partition writer databases.
const WRITER_URLS = arg("writer-urls", process.env.FINAL_LOAD_WRITER_URLS ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
if (WRITER_URLS.length > 8) throw new Error("at most 8 writer URLs are supported");

if (!DATABASE_URL) throw new Error("DATABASE_URL is required");
const ALLOW_STAGING = arg("allow-staging", "0") === "1";
const dbUrl = new URL(DATABASE_URL);
const isLoopback = ["127.0.0.1", "localhost", "::1"].includes(dbUrl.hostname);
if (!isLoopback && !ALLOW_STAGING) {
  throw new Error(
    "final-load refuses a non-loopback DATABASE_URL (pass --allow-staging=1 for verified staging)",
  );
}
if (MAX_USERS < 2 || MAX_USERS > 1000) throw new Error("users must be 2..1000");

const sql = postgres(DATABASE_URL, { max: 2, prepare: false });
const writerSql = WRITER_URLS.map((url) => postgres(url, { max: 2, prepare: false }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Op = {
  feature: string;
  ms: number;
  status: number;
  ok: boolean;
  rateLimited: boolean;
  serverError: boolean;
  // Content-free failure sample for tracing cloud 5xx (request id only).
  diagnostic?: {
    requestId: string | null;
    vercelId: string | null;
    vercelError: string | null;
    contentType: string | null;
    bodyBytes: number;
    bodySnippet: string | null;
    code: string | null;
    at: string;
  };
};
type Fixture = {
  userId: string;
  email: string;
  cookie: string;
  matchId: string;
  partnerId: string;
};

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round((sorted[idx] ?? 0) * 1000) / 1000;
}
function summarize(ops: Op[]) {
  const okOps = ops.filter((o) => o.ok);
  const lat = okOps.map((o) => o.ms).sort((a, b) => a - b);
  const byFeature: Record<string, unknown> = {};
  for (const feature of [...new Set(ops.map((o) => o.feature))]) {
    const list = ops.filter((o) => o.feature === feature);
    const okList = list.filter((o) => o.ok);
    const fl = okList.map((o) => o.ms).sort((a, b) => a - b);
    byFeature[feature] = {
      attempted: list.length,
      successful: okList.length,
      http429: list.filter((o) => o.rateLimited).length,
      http5xx: list.filter((o) => o.serverError).length,
      p50Ms: percentile(fl, 50),
      p95Ms: percentile(fl, 95),
      p99Ms: percentile(fl, 99),
    };
  }
  const failureSamples = ops
    .filter((o) => !o.ok && o.diagnostic)
    .slice(0, 12)
    .map((o) => ({
      feature: o.feature,
      status: o.status,
      ...o.diagnostic,
    }));
  return {
    attempted: ops.length,
    successful: okOps.length,
    http429: ops.filter((o) => o.rateLimited).length,
    http5xx: ops.filter((o) => o.serverError).length,
    otherFailed: ops.filter((o) => !o.ok && !o.rateLimited && !o.serverError).length,
    p50Ms: percentile(lat, 50),
    p95Ms: percentile(lat, 95),
    p99Ms: percentile(lat, 99),
    maxMs: percentile(lat, 100),
    byFeature,
    failureSamples,
  };
}

async function setupFixtures(): Promise<Fixture[]> {
  const pw = await hashPassword(PASSWORD);
  const rows: Fixture[] = [];
  const matches: { id: string; a: string; b: string }[] = [];
  const users: { id: string; name: string; email: string; gender: string }[] = [];
  for (let i = 0; i < MAX_USERS; i += 1) {
    users.push({
      id: `load-${RUN_ID}-${i}`,
      name: `Load User ${i}`,
      email: `load-${RUN_ID}-${i}@load.invalid`,
      gender: i % 2 === 0 ? "man" : "woman",
    });
  }
  for (let p = 0; p < MAX_USERS / 2; p += 1) {
    const a = users[p * 2]!.id;
    const b = users[p * 2 + 1]!.id;
    matches.push({ id: randomUUID(), a: a < b ? a : b, b: a < b ? b : a });
  }
  await sql.begin(async (tx) => {
    for (const u of users) {
      await tx`insert into users (id, name, email, email_verified, dob, age_verified_at, college_id, gender, consent_at)
        values (${u.id}, ${u.name}, ${u.email}, true, '2003-05-01', now(), null, ${u.gender}, now())`;
      await tx`insert into accounts (id, account_id, provider_id, user_id, password)
        values (${`acc-${u.id}`}, ${u.id}, 'credential', ${u.id}, ${pw})`;
      await tx`insert into profiles (user_id, year, branch, prompts, looking_for, bio)
        values (${u.id}, 3, 'Computer Science', '[]'::jsonb, 'friends', 'Load fixture')`;
      await tx`insert into photos (user_id, r2_key, ord, reviewed)
        values (${u.id}, 'e2e/partner-probe.jpg', 0, true)`;
    }
    for (const m of matches) {
      const [a, b] = m.a < m.b ? [m.a, m.b] : [m.b, m.a];
      await tx`insert into matches (id, user_a, user_b, source) values (${m.id}, ${a}, ${b}, 'pair')`;
      await tx`insert into conversation_streams (conversation_id, last_sequence, min_replay_sequence)
        values (${m.id}, 0, 1)`;
      await tx`insert into conversation_inbox (match_id, user_id, last_activity_at)
        values (${m.id}, ${a}, now()), (${m.id}, ${b}, now())`;
    }
  });

  // Real HTTP authentication for every synthetic user, distinct client IPs.
  let cursor = 0;
  let signinsOk = 0;
  let signins429 = 0;
  const signInErrors: string[] = [];
  // Bound auth concurrency and retry transient 429/5xx/network failures with
  // backoff. A burst of 40 concurrent sign-ins can trip the auth rate limiter
  // or a cold serverless pool; real users do not all sign in from one host at
  // the same instant.
  const workers = Array.from({ length: Math.min(16, MAX_USERS) }, async () => {
    for (;;) {
      const i = cursor;
      cursor += 1;
      if (i >= MAX_USERS) return;
      const u = users[i]!;
      let lastError = "auth failed";
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const ip = `10.${20 + Math.floor((i + attempt * 37) / 65536)}.${Math.floor(((i + attempt * 37) / 256) % 256)}.${(i + attempt * 37) % 256}`;
        try {
          const r = await fetch(`${BASE}/api/auth/sign-in/email`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: BASE,
              "x-forwarded-for": ip,
            },
            body: JSON.stringify({ email: u.email, password: PASSWORD }),
            signal: AbortSignal.timeout(20_000),
          });
          if (r.status === 429 || r.status >= 500) {
            if (r.status === 429) signins429 += 1;
            lastError = `${r.status} ${(await r.text().catch(() => "")).slice(0, 80)}`;
            // /sign-in/email is rate-limited to 10/60s per client IP. When
            // many synthetic users sign in from one test host, wait out the
            // window instead of failing setup.
            await sleep(r.status === 429 ? 61_000 : 500 * 2 ** attempt);
            continue;
          }
          if (r.ok) {
            const cookie = (r.headers.getSetCookie?.() ?? [])
              .map((c) => c.split(";")[0])
              .join("; ");
            if (cookie) {
              signinsOk += 1;
              const m = matches[Math.floor(i / 2)]!;
              rows[i] = {
                userId: u.id,
                email: u.email,
                cookie,
                matchId: m.id,
                partnerId: i % 2 === 0 ? m.b : m.a,
              };
            } else lastError = "no cookie";
          } else {
            lastError = `${r.status} ${(await r.text().catch(() => "")).slice(0, 80)}`;
          }
        } catch (error) {
          lastError =
            error instanceof Error ? error.message.slice(0, 120) : String(error);
          await sleep(500 * 2 ** attempt);
          continue;
        }
        break;
      }
      if (!rows[i]) signInErrors.push(`${u.email}: ${lastError}`);
    }
  });
  await Promise.all(workers);
  if (rows.filter(Boolean).length !== MAX_USERS) {
    throw new Error(
      `fixture auth incomplete: ${rows.filter(Boolean).length}/${MAX_USERS}; ${signInErrors.slice(0, 3).join(" | ")}`,
    );
  }
  return { rows, signinsOk, signins429, signInErrors, matches } as unknown as Fixture[];
}

async function timed(
  ops: Op[],
  feature: string,
  url: string,
  init: RequestInit,
  timeoutMs = 20_000,
): Promise<{ status: number; body: unknown }> {
  const t0 = performance.now();
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    const bodyObj =
      body && typeof body === "object" ? (body as Record<string, unknown>) : null;
    const ok = r.status >= 200 && r.status < 300 && bodyObj?.ok !== false;
    const op: Op = {
      feature,
      ms: performance.now() - t0,
      status: r.status,
      ok,
      rateLimited: r.status === 429,
      serverError: r.status >= 500,
    };
    if (!ok && r.status !== 429) {
      op.diagnostic = {
        requestId: r.headers.get("x-request-id"),
        vercelId: r.headers.get("x-vercel-id"),
        vercelError: r.headers.get("x-vercel-error"),
        contentType: r.headers.get("content-type"),
        bodyBytes: text.length,
        bodySnippet: r.status >= 500 ? text.replace(/\s+/g, " ").slice(0, 240) : null,
        code: bodyObj && typeof bodyObj.code === "string" ? bodyObj.code : null,
        at: new Date().toISOString(),
      };
    }
    ops.push(op);
    return { status: r.status, body };
  } catch {
    ops.push({
      feature,
      ms: performance.now() - t0,
      status: 0,
      ok: false,
      rateLimited: false,
      serverError: false,
    });
    return { status: 0, body: null };
  }
}

async function snapshotClient(
  client: ReturnType<typeof postgres>,
  runId: string,
  stageTag: string,
  ids: string[],
) {
  const like = `load-${runId}-${stageTag}-%`;
  const outbox =
    await client`select status, count(*)::int as c from outbox_events group by status`;
  const pending = Number(outbox.find((r) => r.status === "pending")?.c ?? 0);
  const outboxTotal = outbox.reduce((s, r) => s + Number(r.c), 0);
  const [msg] =
    await client`select count(*)::int as c from messages where client_id like ${like}`;
  const dup =
    await client`select count(*)::int as c from (select client_id from messages where client_id like ${like} group by client_id having count(*) > 1) x`;
  // Event sequences are shared by message.created + receipt.delivered/read,
  // so contiguity must be checked on message_events, not messages alone.
  const gaps = await client`
    select count(*)::int as c from (
      select conversation_id, sequence, lag(sequence) over (partition by conversation_id order by sequence) as prev
      from message_events where conversation_id = any(${ids}::uuid[])
    ) x where prev is not null and sequence <> prev + 1`;
  const streamMismatch = await client`
    select count(*)::int as c from conversation_streams s
    left join (select conversation_id, max(sequence) as max_seq from message_events where conversation_id = any(${ids}::uuid[]) group by conversation_id) m
      on m.conversation_id = s.conversation_id
    where s.conversation_id = any(${ids}::uuid[]) and s.last_sequence <> coalesce(m.max_seq, 0)`;
  const [events] =
    await client`select count(*)::int as c from message_events where conversation_id = any(${ids}::uuid[])`;
  const [receipts] =
    await client`select count(*) filter (where type = 'receipt.delivered')::int as delivered, count(*) filter (where type = 'receipt.read')::int as read from message_events where conversation_id = any(${ids}::uuid[])`;
  const [inbox] =
    await client`select count(*)::int as c from conversation_inbox where match_id = any(${ids}::uuid[])`;
  const changes =
    await client`select count(*)::int as c from replication_changes where table_name = 'messages'
    and created_at >= now() - interval '2 hours'`;
  const [replState] =
    await client`select count(*)::int as c from partition_replication_state`;
  const [conns] =
    await client`select count(*)::int as c from pg_stat_activity where datname = current_database()`;
  return {
    outboxPending: pending,
    outboxTotal,
    messagesCommittedByRun: Number(msg?.c ?? 0),
    duplicateClientIds: Number(dup[0]?.c ?? 0),
    sequenceGaps: Number(gaps[0]?.c ?? 0),
    streamSequenceMismatches: Number(streamMismatch[0]?.c ?? 0),
    messageEventsTotal: Number(events?.c ?? 0),
    deliveredReceiptEvents: Number(receipts?.delivered ?? 0),
    readReceiptEvents: Number(receipts?.read ?? 0),
    inboxRows: Number(inbox?.c ?? 0),
    replicationCaptureMessages: Number(changes[0]?.c ?? 0),
    replicationTargetsConfigured: Number(replState?.c ?? 0),
    connections: Number(conns?.c ?? 0),
  };
}

type SnapshotBase = Awaited<ReturnType<typeof snapshotClient>>;
type WriterSnapshot = SnapshotBase & { label: string };
type DbSnapshot = SnapshotBase & {
  writerChecks?: WriterSnapshot[];
  writerVerificationEnabled?: boolean;
};

async function dbSnapshot(
  runId: string,
  matchIds: string[],
  stageTag = "stage",
): Promise<DbSnapshot> {
  const ids = matchIds.length > 0 ? matchIds : ["00000000-0000-0000-0000-000000000000"];
  const control = await snapshotClient(sql, runId, stageTag, ids);
  if (writerSql.length === 0) return control;
  const writers: WriterSnapshot[] = [];
  for (let i = 0; i < writerSql.length; i += 1) {
    const writer = await snapshotClient(writerSql[i]!, runId, stageTag, ids);
    writers.push({ label: `writer-${i + 1}`, ...writer });
  }
  const sum = (key: keyof SnapshotBase) =>
    writers.reduce((total, writer) => total + Number(writer[key] ?? 0), 0);
  return {
    ...control,
    outboxPending: sum("outboxPending"),
    outboxTotal: sum("outboxTotal"),
    messagesCommittedByRun: sum("messagesCommittedByRun"),
    duplicateClientIds: sum("duplicateClientIds"),
    sequenceGaps: sum("sequenceGaps"),
    streamSequenceMismatches: sum("streamSequenceMismatches"),
    messageEventsTotal: sum("messageEventsTotal"),
    deliveredReceiptEvents: sum("deliveredReceiptEvents"),
    readReceiptEvents: sum("readReceiptEvents"),
    inboxRows: sum("inboxRows"),
    replicationCaptureMessages: sum("replicationCaptureMessages"),
    replicationTargetsConfigured: Math.max(
      control.replicationTargetsConfigured,
      ...writers.map((writer) => writer.replicationTargetsConfigured),
    ),
    writerChecks: writers,
    writerVerificationEnabled: true,
  };
}

async function runStage(
  name: string,
  fixtures: Fixture[],
  users: number,
  seconds: number,
  thinkMs: number,
  runId: string,
  stageTag: string,
  matchIds: string[],
) {
  const before = await dbSnapshot(runId, matchIds, stageTag);
  const ops: Op[] = [];
  const end = Date.now() + seconds * 1000;
  const safetyStop: string | null = null;
  const rssSamples: number[] = [];
  let lastLog = Date.now();
  const monitor = setInterval(() => {
    rssSamples.push(Math.round(process.memoryUsage().rss / 1048576));
    if (Date.now() - lastLog >= 60000) {
      lastLog = Date.now();
      console.log(
        "progress " +
          name +
          " elapsed=" +
          Math.round((Date.now() - (end - seconds * 1000)) / 1000) +
          "s ops=" +
          ops.length +
          " ok=" +
          ops.filter((o) => o.ok).length +
          " 429=" +
          ops.filter((o) => o.rateLimited).length,
      );
    }
  }, 2000);
  let cursor = 0;
  const workers = Array.from({ length: users }, async () => {
    const i = cursor;
    cursor += 1;
    const f = fixtures[i]!;
    const h = (extra: Record<string, string> = {}) => ({
      origin: BASE,
      cookie: f.cookie,
      "x-forwarded-for": `10.${100 + Math.floor(i / 65536)}.${Math.floor((i / 256) % 256)}.${i % 256}`,
      ...extra,
    });
    let seq = 0;
    let lastSequence = 0;
    let lastAuthCheck = 0;
    while (Date.now() < end && !safetyStop) {
      seq += 1;
      // B96: client IDs are unique per (run, stage, user, sequence). Only the
      // explicit offline-queue replay below reuses this same ID.
      const clientId = `load-${runId}-${stageTag}-${i}-${seq}`;
      // Session validation is unnecessary every loop. Better Auth's 100/60s
      // rate limit is a rolling window: polling faster than the 60s window
      // never resets the counter. Check once at start and every 5 minutes.
      if (lastAuthCheck === 0 || Date.now() - lastAuthCheck >= 300_000) {
        await timed(ops, "auth_session", `${BASE}/api/auth/get-session`, {
          headers: h(),
        });
        lastAuthCheck = Date.now();
      }
      await timed(ops, "inbox", `${BASE}/api/chatmesh/inbox`, { headers: h() });
      const sent = await timed(ops, "message_send", `${BASE}/api/chatmesh/messages`, {
        method: "POST",
        headers: h({ "content-type": "application/json" }),
        body: JSON.stringify({ matchId: f.matchId, clientId, body: `load ${i}-${seq}` }),
      });
      const sentBody = sent.body as {
        data?: { message?: { sequence?: number }; duplicate?: boolean };
      } | null;
      const messageSeq = Number(sentBody?.data?.message?.sequence ?? 0);
      const replay = await timed(
        ops,
        "offline_queue_replay",
        `${BASE}/api/chatmesh/messages`,
        {
          method: "POST",
          headers: h({ "content-type": "application/json" }),
          body: JSON.stringify({
            matchId: f.matchId,
            clientId,
            body: `load ${i}-${seq}`,
          }),
        },
      );
      const replayBody = replay.body as {
        data?: { message?: { id?: string }; duplicate?: boolean };
      } | null;
      if (replay.status === 200 && replayBody?.data?.duplicate !== true) {
        ops[ops.length - 1]!.ok = false;
      }
      const newSeq = messageSeq > 0 ? messageSeq : lastSequence;
      if (newSeq > 0) lastSequence = newSeq;
      await timed(
        ops,
        "message_sync",
        `${BASE}/api/chatmesh/sync?conversation=${f.matchId}&after=${Math.max(0, lastSequence - 1)}&limit=50`,
        { headers: h() },
      );
      await timed(
        ops,
        "message_history",
        `${BASE}/api/chatmesh/conversations/${f.matchId}/history?limit=20`,
        { headers: h() },
      );
      await timed(ops, "receipt_delivered", `${BASE}/api/chatmesh/receipts`, {
        method: "POST",
        headers: h({ "content-type": "application/json" }),
        body: JSON.stringify({
          matchId: f.matchId,
          kind: "delivered",
          sequence: Math.max(1, lastSequence),
        }),
      });
      await timed(ops, "receipt_read", `${BASE}/api/chatmesh/receipts`, {
        method: "POST",
        headers: h({ "content-type": "application/json" }),
        body: JSON.stringify({
          matchId: f.matchId,
          kind: "read",
          sequence: Math.max(1, lastSequence),
        }),
      });
      await sleep(thinkMs);
    }
  });
  await Promise.all(workers);
  clearInterval(monitor);
  const after = await dbSnapshot(runId, matchIds, stageTag);
  const summary = summarize(ops);
  const durationSeconds = Math.max(0.1, (Date.now() - (end - seconds * 1000)) / 1000);
  const msgOk = Number(
    (summary.byFeature as Record<string, { successful: number }>).message_send
      ?.successful ?? 0,
  );
  return {
    name,
    concurrentUsers: users,
    durationSeconds: Math.round(durationSeconds * 10) / 10,
    ...summary,
    messageCommitsPerSecond: Math.round((msgOk / durationSeconds) * 100) / 100,
    queueGrowth: {
      outboxPendingBefore: before.outboxPending,
      outboxPendingAfter: after.outboxPending,
      delta: after.outboxPending - before.outboxPending,
      outboxTotalBefore: before.outboxTotal,
      outboxTotalAfter: after.outboxTotal,
    },
    checks: {
      messagesCommittedByRun: after.messagesCommittedByRun,
      duplicateClientIds: after.duplicateClientIds,
      sequenceGaps: after.sequenceGaps,
      streamSequenceMismatches: after.streamSequenceMismatches,
      messageEventsTotal: after.messageEventsTotal,
      deliveredReceiptEvents: after.deliveredReceiptEvents ?? 0,
      readReceiptEvents: after.readReceiptEvents ?? 0,
      inboxRows: after.inboxRows ?? 0,
      replicationCaptureMessages: after.replicationCaptureMessages,
      replicationTargetsConfigured: after.replicationTargetsConfigured,
      writerVerificationEnabled: Boolean(after.writerVerificationEnabled),
      writerChecks: after.writerChecks ?? [],
      connectionsBefore: before.connections,
      connectionsAfter: after.connections,
      replicationLagMs: null,
      replicationLagNote:
        "No remote replication target is configured in this single-DB staging run; capture trigger rows are measured, target lag is verified by dbmesh replication tests.",
    },
    harnessRssMaxMiB: Math.max(0, ...rssSamples),
    safetyStop,
  };
}

async function main() {
  const targetValidation = await assertDatabaseTarget({
    url: DATABASE_URL,
    operation: "final-load",
  });
  if (!isLoopback && targetValidation.classification.role !== "staging") {
    throw new Error(
      `final-load allows non-loopback only for verified staging targets (got ${targetValidation.classification.role})`,
    );
  }
  for (let i = 0; i < WRITER_URLS.length; i += 1) {
    const writerUrl = new URL(WRITER_URLS[i]!);
    const writerLoopback = ["127.0.0.1", "localhost", "::1"].includes(writerUrl.hostname);
    const writerValidation = await assertDatabaseTarget({
      url: WRITER_URLS[i],
      operation: "final-load-writer-checks",
    });
    if (
      !writerLoopback &&
      (writerValidation.classification.role !== "staging" || !ALLOW_STAGING)
    ) {
      throw new Error(
        `final-load writer-${i + 1} must be loopback or verified staging (got ${writerValidation.classification.role})`,
      );
    }
  }
  const started = Date.now();
  const setupStarted = Date.now();
  type FixtureSetup = {
    rows: Fixture[];
    signinsOk: number;
    signins429: number;
    signInErrors: string[];
    matches: { id: string; a: string; b: string }[];
  };
  let fixturesReused = false;
  let setup: FixtureSetup;
  if (FIXTURES_FILE && existsSync(FIXTURES_FILE)) {
    const saved = JSON.parse(readFileSync(FIXTURES_FILE, "utf8")) as FixtureSetup;
    if (
      !Array.isArray(saved.rows) ||
      saved.rows.filter(Boolean).length < MAX_USERS ||
      !Array.isArray(saved.matches) ||
      saved.matches.length < Math.ceil(MAX_USERS / 2)
    ) {
      throw new Error(
        `fixtures file ${FIXTURES_FILE} has ${saved.rows?.length ?? 0} rows / ${saved.matches?.length ?? 0} matches; ${MAX_USERS} users required`,
      );
    }
    setup = saved;
    fixturesReused = true;
  } else {
    setup = (await setupFixtures()) as unknown as FixtureSetup;
    if (FIXTURES_FILE) {
      writeFileSync(
        FIXTURES_FILE,
        JSON.stringify({ createdAt: new Date().toISOString(), ...setup }),
      );
    }
  }
  const fixtures = setup.rows;
  const setupMs = fixturesReused ? 0 : Date.now() - setupStarted;
  console.log(
    `setup users=${MAX_USERS} signinsOk=${setup.signinsOk} signins429=${setup.signins429} setupMs=${setupMs} reused=${fixturesReused}`,
  );
  const allMatchIds = setup.matches.map((m) => m.id);
  const output: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    runId: RUN_ID,
    base: BASE,
    config: {
      levels: LEVELS,
      stageSeconds: STAGE_SECONDS,
      soak: { seconds: SOAK_SECONDS, users: SOAK_USERS },
      thinkMs: THINK_MS,
      soakThinkMs: SOAK_THINK_MS,
      maxUsers: MAX_USERS,
    },
    fixture: {
      users: MAX_USERS,
      pairs: allMatchIds.length,
      authSigninsOk: setup.signinsOk,
      authSignins429: setup.signins429,
      setupMs,
      reused: fixturesReused,
    },
    stages: [],
    inProgress: true,
  };
  const flush = () => writeFileSync(OUT, JSON.stringify(output, null, 2));
  flush();
  for (const level of LEVELS) {
    const matchIds = allMatchIds.slice(0, Math.ceil(level / 2));
    const stage = await runStage(
      `stage_${level}_concurrent`,
      fixtures,
      level,
      STAGE_SECONDS,
      THINK_MS,
      RUN_ID,
      `stage${level}`,
      matchIds,
    );
    (output.stages as unknown[]).push(stage);
    flush();
    console.log(
      `stage users=${level} attempted=${(stage as { attempted: number }).attempted} ok=${(stage as { successful: number }).successful} 429=${(stage as { http429: number }).http429} 5xx=${(stage as { http5xx: number }).http5xx} msg/s=${(stage as { messageCommitsPerSecond: number }).messageCommitsPerSecond} p95=${(stage as { p95Ms: number | null }).p95Ms}ms`,
    );
  }

  if (SOAK_SECONDS > 0) {
    const soakIds = allMatchIds.slice(0, Math.ceil(SOAK_USERS / 2));
    const soak = await runStage(
      "sustained_soak",
      fixtures,
      SOAK_USERS,
      SOAK_SECONDS,
      SOAK_THINK_MS,
      RUN_ID,
      `soak${SOAK_USERS}`,
      soakIds,
    );
    output.soak = soak;
    output.inProgress = false;
    flush();
    console.log(
      `soak users=${SOAK_USERS} seconds=${SOAK_SECONDS} attempted=${(soak as { attempted: number }).attempted} ok=${(soak as { successful: number }).successful} 429=${(soak as { http429: number }).http429} 5xx=${(soak as { http5xx: number }).http5xx}`,
    );
  }
  output.inProgress = false;
  output.completedAt = new Date().toISOString();
  output.totalDurationMs = Date.now() - started;
  flush();
  await sql.end().catch(() => undefined);
  await Promise.all(writerSql.map((client) => client.end().catch(() => undefined)));
  console.log(`wrote ${OUT}`);
}
main().catch(async (error) => {
  console.error("final-load failed:", error instanceof Error ? error.stack : error);
  await sql.end().catch(() => undefined);
  await Promise.all(writerSql.map((client) => client.end().catch(() => undefined)));
  process.exit(1);
});
