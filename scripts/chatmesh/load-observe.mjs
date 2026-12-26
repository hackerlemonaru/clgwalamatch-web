#!/usr/bin/env node
/**
 * Load/soak observability wrapper.
 *
 * Runs a load child process while sampling database connection states, lock
 * wait counts, replication lag, outbox backlog, provider quota samples and
 * (when available) staging diagnostics pool-wait metrics. Measurements are
 * persisted after every sample with an atomic rename so a later process crash
 * cannot erase the observation period.
 *
 * Usage:
 *   node scripts/chatmesh/load-observe.mjs [soak|load] \
 *     [--out=file] [--interval-ms=15000] [--diagnostics-ms=60000] \
 *     [--idle-ms=65000] [--base=https://...] [-- <child command and args>]
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import postgres from "postgres";

const env = Object.fromEntries(
  readFileSync(".env.local", "utf8")
    .split(/\r?\n/)
    .filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l))
    .map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, "")];
    }),
);
const controlUrl = readFileSync(".secrets/cloud-staging-control-uri.txt", "utf8").trim();
const targets = [
  { label: "control", url: controlUrl },
  { label: "a2", url: env.CHAT_NEON_DATABASE_URL_2 },
  { label: "a3b", url: env.CHAT_NEON_DATABASE_URL_3B },
];
const clients = Object.fromEntries(
  targets.map((t) => [
    t.label,
    postgres(t.url, {
      max: 1,
      connect_timeout: 20,
      prepare: false,
      connection: { application_name: "chatmesh-p7-monitor", statement_timeout: 6000 },
    }),
  ]),
);

const flags = {};
const positional = [];
let sawSeparator = false;
for (const item of process.argv.slice(2)) {
  if (item === "--") { sawSeparator = true; continue; }
  if (!sawSeparator && item.startsWith("--")) {
    const eq = item.indexOf("=");
    if (eq > 0) flags[item.slice(2, eq)] = item.slice(eq + 1);
    else flags[item.slice(2)] = "true";
    continue;
  }
  positional.push(item);
}
let mode = flags.mode === "soak" || positional[0] === "soak" ? "soak" : "load";
const childArgs = positional[0] === "soak" || positional[0] === "load" ? positional.slice(1) : positional;
const outFile =
  flags.out ?? env.OBSERVE_OUT ?? (mode === "soak" ? ".secrets/p7-soak-observability.json" : ".secrets/p7-load-observability.json");
const intervalMs = Number(flags["interval-ms"] ?? env.OBSERVE_INTERVAL_MS ?? (mode === "soak" ? 15000 : 2000));
const diagnosticsMs = Number(flags["diagnostics-ms"] ?? env.OBSERVE_DIAGNOSTICS_MS ?? 60000);
const idleMs = Number(flags["idle-ms"] ?? env.OBSERVE_IDLE_MS ?? 65000);
const base = flags.base ?? process.env.CLOUD_BASE ?? "https://chatmesh-staging-cloud.vercel.app";
const childCmd = childArgs[0]?.endsWith(".mjs") ? childArgs[0] : ".secrets/cloud-load-staged.mjs";
const childRest = childArgs[0]?.endsWith(".mjs") ? childArgs.slice(1) : (childArgs.length ? childArgs : ["2,5,10,25,50"]);

const sample = {
  startedAt: new Date().toISOString(),
  mode,
  command: [childCmd, ...childRest],
  intervalMs,
  diagnosticsMs,
  base,
  samples: [],
  diagnostics: [],
  errors: [],
  persistedAt: null,
};

function loadTaskSecret() {
  if (process.env.CHATMESH_TASK_SECRET) return process.env.CHATMESH_TASK_SECRET;
  try {
    const secrets = JSON.parse(readFileSync(".secrets/cloud-task-secrets.json", "utf8"));
    return secrets.CHATMESH_TASK_SECRET || secrets.CRON_SECRET || null;
  } catch {
    return null;
  }
}
const taskSecret = loadTaskSecret();

export function summarizeSamples(input) {
  const sum = {
    samples: input.samples.length,
    diagnosticsSamples: (input.diagnostics ?? []).length,
    maxActive: {},
    maxIdle: {},
    maxIdleInTx: {},
    maxTotal: {},
    maxRuntimeApps: {},
    maxLockWaitConnections: {},
    minConnectionHeadroom: {},
    outboxPendingMax: {},
    outboxPendingFirst: {},
    outboxPendingLast: {},
    outboxOldestPendingLast: {},
    outboxTotalFirst: {},
    outboxTotalLast: {},
    placementStatesLast: null,
    writerChangeMaxLast: {},
    targetCheckpointMaxLast: {},
    targetCheckpointLastAt: {},
    targetStateCountLast: {},
    replicationLagLast: null,
    replicationLagMaxMs: null,
    quotaSamplesLast: null,
    quotaSamplesFirst: null,
    poolWaitDiagnosticsLast: null,
    poolWaitDiagnosticsMaxMs: null,
    errorCount: (input.errors ?? []).length,
  };
  for (const { label } of targets) {
    let maxActive = 0, maxIdle = 0, maxIdleTx = 0, maxTotal = 0, maxRuntime = 0;
    let maxLock = 0, minHeadroom = null;
    for (const s of input.samples) {
      const d = s[label];
      if (!d || d.error || !d.byState) continue;
      maxActive = Math.max(maxActive, Number(d.byState.active ?? 0));
      maxIdle = Math.max(maxIdle, Number(d.byState.idle ?? 0));
      maxIdleTx = Math.max(maxIdleTx, Number(d.byState["idle in transaction"] ?? 0));
      const total = Object.values(d.byState).reduce((a, b) => a + Number(b), 0);
      maxTotal = Math.max(maxTotal, total);
      maxLock = Math.max(maxLock, Number(d.lockWaitCount ?? 0));
      if (d.maxConnections > 0) {
        const headroom = d.maxConnections - total;
        minHeadroom = minHeadroom === null ? headroom : Math.min(minHeadroom, headroom);
      }
      const runtimeApps = (d.apps ?? []).filter(
        (a) =>
          String(a.app).startsWith("chatmesh") &&
          a.app !== "chatmesh-p7-monitor" &&
          !String(a.app).startsWith("chatmesh-p7-"),
      );
      maxRuntime = Math.max(maxRuntime, runtimeApps.reduce((a, b) => a + Number(b.n), 0));
    }
    sum.maxActive[label] = maxActive;
    sum.maxIdle[label] = maxIdle;
    sum.maxIdleInTx[label] = maxIdleTx;
    sum.maxTotal[label] = maxTotal;
    sum.maxRuntimeApps[label] = maxRuntime;
    sum.maxLockWaitConnections[label] = maxLock;
    sum.minConnectionHeadroom[label] = minHeadroom === null ? 0 : minHeadroom;
  }
  for (const label of ["a2", "a3b"]) {
    const vals = input.samples.map((s) => s[label]?.outbox).filter(Boolean);
    const totals = vals.map((v) => Object.values(v.byStatus).reduce((a, b) => a + Number(b), 0));
    const pend = vals.map((v) => Number(v.byStatus.pending ?? 0));
    const oldest = vals.at(-1)?.oldestByStatus?.pending ?? null;
    sum.outboxPendingFirst[label] = pend.at(0) ?? 0;
    sum.outboxPendingMax[label] = Math.max(0, ...pend);
    sum.outboxPendingLast[label] = pend.at(-1) ?? 0;
    sum.outboxTotalFirst[label] = totals.at(0) ?? 0;
    sum.outboxTotalLast[label] = totals.at(-1) ?? 0;
    sum.outboxOldestPendingLast[label] = oldest;
  }
  const ctrl = input.samples.map((s) => s.control?.replication).filter(Boolean);
  sum.placementStatesLast = ctrl.at(-1)?.placements ?? null;
  for (const label of ["a2", "a3b"]) {
    const reps = input.samples.map((s) => s[label]?.replication).filter(Boolean);
    const last = reps.at(-1);
    sum.writerChangeMaxLast[label] = last?.maxChangeId ?? null;
    sum.targetCheckpointMaxLast[label] = last?.maxCheckpointChangeId ?? null;
    sum.targetCheckpointLastAt[label] = last?.lastCheckpointAt ?? null;
    sum.targetStateCountLast[label] = last?.targetStates ?? null;
  }
  const lags = input.samples.map((s) => s.replicationLag).filter(Boolean);
  sum.replicationLagLast = lags.at(-1) ?? null;
  const lagValues = lags
    .flatMap((l) => [l.a2ToA3b?.oldestUnappliedAgeMs, l.a3bToA2?.oldestUnappliedAgeMs])
    .filter((v) => typeof v === "number" && Number.isFinite(v));
  sum.replicationLagMaxMs = lagValues.length ? Math.max(...lagValues) : null;
  const quotas = input.samples.map((s) => s.control?.quota).filter(Boolean);
  sum.quotaSamplesFirst = quotas.at(0) ?? null;
  sum.quotaSamplesLast = quotas.at(-1) ?? null;
  const diags = input.diagnostics ?? [];
  sum.poolWaitDiagnosticsLast = diags.at(-1) ?? null;
  const pool = diags
    .map((d) => d.pool?.poolAcquireWarmMs)
    .filter((v) => typeof v === "number" && Number.isFinite(v));
  sum.poolWaitDiagnosticsMaxMs = pool.length ? Math.max(...pool) : null;
  return sum;
}

function persist() {
  const payload = {
    ...sample,
    persistedAt: new Date().toISOString(),
    summary: summarizeSamples(sample),
  };
  const tmp = `${outFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2));
  renameSync(tmp, outFile);
}

async function dbSnap(label) {
  const sql = clients[label];
  const activity = await sql`
    select coalesce(application_name, '') as app, coalesce(state, 'null') as state,
           coalesce(wait_event_type, '') as wait_type, count(*)::int as n
      from pg_stat_activity
     where datname = current_database() and application_name <> 'chatmesh-p7-monitor'
     group by 1, 2, 3 order by 4 desc`;
  const maxc = await sql`select current_setting('max_connections') as maxc`;
  const byState = {};
  const waitTypes = {};
  const apps = [];
  let lockWaitCount = 0;
  for (const row of activity) {
    const n = Number(row.n);
    byState[row.state] = (byState[row.state] ?? 0) + n;
    if (row.wait_type) {
      waitTypes[row.wait_type] = (waitTypes[row.wait_type] ?? 0) + n;
      if (row.wait_type === "Lock") lockWaitCount += n;
    }
    if (row.app) apps.push({ app: row.app, state: row.state, waitType: row.wait_type || null, n });
  }
  const maxConnections = Number(maxc[0]?.maxc ?? 0);
  const total = Object.values(byState).reduce((a, b) => a + b, 0);
  return {
    maxConnections,
    total,
    headroom: maxConnections > 0 ? maxConnections - total : null,
    lockWaitCount,
    waitTypes,
    byState,
    apps: apps.slice(0, 25),
  };
}

async function replicationLagSnapshot(out) {
  const a2 = out.a2?.replication;
  const a3b = out.a3b?.replication;
  if (!a2 || !a3b || out.a2?.error || out.a3b?.error) return null;
  async function pendingFrom(sourceLabel, sourceMaxChangeId, targetCheckpointId) {
    const cp = Number(targetCheckpointId ?? 0);
    if (!Number.isFinite(cp)) return null;
    try {
      const rows = await clients[sourceLabel]`
        select count(*)::int as n,
               coalesce(extract(epoch from (now() - min(created_at))) * 1000, 0)::float as oldest_ms
          from (select created_at from replication_changes where id > ${cp} order by id limit 1000) x`;
      const n = Number(rows[0]?.n ?? 0);
      return {
        pendingChanges: Math.max(0, Number(sourceMaxChangeId ?? 0) - cp),
        sampledPendingRows: n,
        pendingAtLeast: n,
        oldestUnappliedAgeMs: n > 0 ? Math.round(Number(rows[0]?.oldest_ms ?? 0)) : 0,
      };
    } catch (error) {
      return { error: String(error?.message ?? error).slice(0, 140) };
    }
  }
  return {
    a2ToA3b: await pendingFrom("a2", a2.maxChangeId, a3b.maxCheckpointChangeId),
    a3bToA2: await pendingFrom("a3b", a3b.maxChangeId, a2.maxCheckpointChangeId),
  };
}

async function diagnosticsSnap() {
  if (!taskSecret) return { at: new Date().toISOString(), error: "task_secret_unavailable" };
  const at = new Date().toISOString();
  try {
    const res = await fetch(`${base}/api/chatmesh/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${taskSecret}` },
      body: JSON.stringify({ task: "diagnostics", trigger: "phase7-observer" }),
      signal: AbortSignal.timeout(25_000),
    });
    const json = await res.json().catch(() => null);
    const phases = json?.phases?.phases ?? {};
    return {
      at,
      status: res.status,
      ok: Boolean(json?.ok),
      pool: {
        appPoolColdQueryMs: json?.db?.warm?.appPoolColdQueryMs ?? null,
        poolAcquireWarmMs: json?.db?.warm?.poolAcquireWarmMs ?? null,
        poolAcquireSecondMs: json?.db?.warm?.poolAcquireSecondMs ?? null,
        sqlExecWarmMs: json?.db?.warm?.sqlExecWarmMs ?? null,
        sqlExecSecondMs: json?.db?.warm?.sqlExecSecondMs ?? null,
        lockWaitProbeMs: json?.db?.lockWait?.probeHeldMs ?? null,
        lockWaitTimedOutAsExpected: json?.db?.lockWait?.timedOutAsExpected ?? null,
        phasePoolAcquireWarm: phases.db_pool_acquire_warm ?? null,
        phasePoolAcquireSecond: phases.db_pool_acquire_second ?? null,
      },
      mesh: json?.mesh ?? null,
      durationMs: json?.durationMs ?? null,
    };
  } catch (error) {
    return {
      at,
      error: String(error?.name === "TimeoutError" ? "timeout" : error?.message ?? error).slice(0, 160),
    };
  }
}

async function snap() {
  const at = new Date().toISOString();
  const out = { at };
  for (const { label } of targets) {
    try {
      out[label] = await dbSnap(label);
    } catch (e) {
      out[label] = { error: String(e?.message ?? e).slice(0, 140) };
      sample.errors.push({ at, label, error: out[label].error });
    }
  }
  try {
    const c = clients.control;
    const placements = await c`select replication_state, count(*)::int as n from database_placements group by 1 order by 1`;
    let checkpoints = null;
    try {
      const cps = await c`select count(*)::int as n, max(updated_at)::text as last from replication_target_checkpoints`;
      checkpoints = { count: Number(cps[0]?.n ?? 0), lastUpdatedAt: cps[0]?.last ?? null };
    } catch (e) {
      checkpoints = { error: String(e?.message ?? e).slice(0, 100) };
    }
    out.control.replication = {
      placements: Object.fromEntries(placements.map((r) => [r.replication_state, Number(r.n)])),
      checkpoints,
    };
    const targetCps = await c`select max(last_change_id)::bigint as n, max(updated_at)::text as last from replication_target_checkpoints`;
    out.control.replication.maxCheckpointChangeId = Number(targetCps[0]?.n ?? 0);
    out.control.replication.lastCheckpointAt = targetCps[0]?.last ?? null;
  } catch (e) {
    sample.errors.push({ at, label: "control-replication", error: String(e?.message ?? e).slice(0, 140) });
  }
  try {
    const c = clients.control;
    const quota = await c`
      select count(*)::int as total,
             max(measured_at)::text as last_measured_at,
             count(*) filter (where unknown)::int as unknown_count,
             count(*) filter (where measured_at > now() - interval '10 minutes')::int as recent_count
        from provider_quota_samples`;
    const providers = await c`select state, count(*)::int as n from provider_nodes group by 1 order by 1`;
    out.control.quota = {
      totalSamples: Number(quota[0]?.total ?? 0),
      lastMeasuredAt: quota[0]?.last_measured_at ?? null,
      unknownCount: Number(quota[0]?.unknown_count ?? 0),
      recentSamples10m: Number(quota[0]?.recent_count ?? 0),
      providerStates: Object.fromEntries(providers.map((r) => [r.state, Number(r.n)])),
    };
  } catch (e) {
    sample.errors.push({ at, label: "control-quota", error: String(e?.message ?? e).slice(0, 140) });
  }
  for (const label of ["a2", "a3b"]) {
    try {
      const w = clients[label];
      const outbox = await w`
        select status, count(*)::int as n, min(created_at)::text as oldest,
               coalesce(extract(epoch from (now() - min(created_at))) * 1000, 0)::float as oldest_age_ms
          from outbox_events group by 1 order by 1`;
      const ch = await w`select count(*)::int as n, max(id)::bigint as max_id from replication_changes`;
      const seq = await w`select last_value::bigint as n from replication_changes_id_seq`;
      const cps = await w`select count(*)::int as n, max(last_change_id)::bigint as max_cp, max(updated_at)::text as last from replication_target_checkpoints`;
      const st = await w`select count(*)::int as n from partition_replication_state`;
      out[label].outbox = {
        byStatus: Object.fromEntries(outbox.map((r) => [r.status, Number(r.n)])),
        oldestByStatus: Object.fromEntries(outbox.map((r) => [r.status, r.oldest])),
        oldestAgeMsByStatus: Object.fromEntries(
          outbox.map((r) => [r.status, r.oldest ? Math.round(Number(r.oldest_age_ms ?? 0)) : null]),
        ),
      };
      out[label].replication = {
        changeRows: Number(ch[0]?.n ?? 0),
        maxChangeId: Number(ch[0]?.max_id ?? 0),
        sequenceLast: Number(seq[0]?.n ?? 0),
        checkpointCount: Number(cps[0]?.n ?? 0),
        maxCheckpointChangeId: Number(cps[0]?.max_cp ?? 0),
        lastCheckpointAt: cps[0]?.last ?? null,
        targetStates: Number(st[0]?.n ?? 0),
      };
    } catch (e) {
      sample.errors.push({ at, label: `${label}-mesh`, error: String(e?.message ?? e).slice(0, 140) });
    }
  }
  try {
    out.replicationLag = await replicationLagSnapshot(out);
  } catch (e) {
    out.replicationLag = { error: String(e?.message ?? e).slice(0, 140) };
    sample.errors.push({ at, label: "replication-lag", error: out.replicationLag.error });
  }
  sample.samples.push(out);
  persist();
  return out;
}

let lastDiagnosticsAt = 0;
async function maybeDiagnostics(force = false) {
  if (!taskSecret || diagnosticsMs <= 0) return;
  const now = Date.now();
  if (!force && now - lastDiagnosticsAt < diagnosticsMs) return;
  lastDiagnosticsAt = now;
  const result = await diagnosticsSnap();
  sample.diagnostics.push(result);
  persist();
}

let persisting = true;
function safeFinish() {
  if (persisting) {
    try { persist(); } catch { /* keep the previous valid file */ }
  }
}

const started = Date.now();
console.log(`[observe] start ${new Date().toISOString()} cmd=${childCmd} ${childRest.join(" ")} out=${outFile}`);
await snap();
await maybeDiagnostics(true);
const child = spawn(process.execPath, [childCmd, ...childRest], {
  env: { ...process.env, LOAD_LABEL: process.env.LOAD_LABEL ?? (mode === "soak" ? "soak" : "p7") },
  stdio: ["ignore", "pipe", "pipe"],
});
let stdout = "";
let stderr = "";
child.stdout.on("data", (d) => { stdout += d.toString(); process.stdout.write(d); });
child.stderr.on("data", (d) => { stderr += d.toString(); process.stderr.write(d); });
let sampling = true;
let inFlight = false;
const timer = setInterval(async () => {
  if (!sampling || inFlight) return;
  inFlight = true;
  try {
    await snap();
    await maybeDiagnostics();
  } catch (e) {
    sample.errors.push({ at: new Date().toISOString(), label: "sample", error: String(e?.message ?? e).slice(0, 140) });
    persist();
  } finally {
    inFlight = false;
  }
}, intervalMs);
const diagTimer = diagnosticsMs > 0
  ? setInterval(async () => { try { await maybeDiagnostics(); } catch { /* recorded in diagnostics */ } }, Math.min(diagnosticsMs, 30000))
  : null;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    sampling = false;
    safeFinish();
    try { child.kill(signal); } catch { /* already gone */ }
    process.exit(130);
  });
}
const exitCode = await new Promise((resolve) =>
  child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0))),
);
await new Promise((r) => setTimeout(r, 2500));
sampling = false;
clearInterval(timer);
if (diagTimer) clearInterval(diagTimer);
await new Promise((r) => {
  const wait = setInterval(() => { if (!inFlight) { clearInterval(wait); r(); } }, 200);
});
await snap();
if (idleMs > 0) await new Promise((r) => setTimeout(r, idleMs));
const afterIdle = await snap();
sample.finishedAt = new Date().toISOString();
sample.durationMs = Date.now() - started;
sample.exitCode = exitCode;
sample.stdoutTail = stdout.slice(-4000);
sample.stderrTail = stderr.slice(-2000);
sample.afterIdle65s = afterIdle;
try {
  sample.summary = summarizeSamples(sample);
} catch (error) {
  sample.summaryError = String(error?.stack ?? error).slice(0, 800);
}
persist();
persisting = false;
console.log(`[observe] done exit=${exitCode} durationMs=${sample.durationMs} file=${outFile} samples=${sample.samples.length}`);
if (sample.summary) {
  console.log(JSON.stringify({
    exitCode,
    summary: sample.summary,
    afterIdle: {
      control: afterIdle.control?.byState ?? null,
      a2: afterIdle.a2?.byState ?? null,
      a3b: afterIdle.a3b?.byState ?? null,
    },
    errors: sample.errors.slice(0, 5),
  }, null, 2));
}
await Promise.all(Object.values(clients).map((c) => c.end({ timeout: 3 }).catch(() => undefined)));
process.exit(exitCode);
