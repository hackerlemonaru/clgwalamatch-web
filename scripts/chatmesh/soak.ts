import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import postgres from "postgres";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

/**
 * Application-level synthetic workload harness.
 *
 * Runs mixed authenticated HTTP workloads against a local app server (never a
 * live provider), persists progress every few seconds, monitors host
 * resources, and auto-stops on safety thresholds. All state is local test data.
 */

const BASE = process.env.SOAK_BASE ?? "http://127.0.0.1:3100";
const EMAIL = process.env.SOAK_EMAIL ?? "e2e1@test.invalid";
const PASSWORD = process.env.SOAK_PASSWORD ?? "E2ePass123!";
const DATABASE_URL =
  process.env.SOAK_DATABASE_URL ?? "postgres://cwm@127.0.0.1:56432/cwm_e2e";
const SOAK_SECONDS = Number(process.env.SOAK_SECONDS ?? 30);
const STAGES = [
  { users: 50, seconds: Number(process.env.SOAK_STAGE_SECONDS ?? 5) },
  { users: 100, seconds: Number(process.env.SOAK_STAGE_SECONDS ?? 5) },
  { users: 200, seconds: Number(process.env.SOAK_STAGE_SECONDS ?? 5) },
  { users: 500, seconds: Number(process.env.SOAK_STAGE_SECONDS ?? 5) },
];
const PROGRESS_FILE = process.env.SOAK_PROGRESS ?? ".secrets/soak-progress.json";
const RESULTS_FILE = process.env.SOAK_RESULTS ?? ".secrets/soak-results.json";

type Sample = {
  feature: string;
  ms: number;
  ok: boolean;
  rateLimited: boolean;
  status: number;
};
type StageResult = {
  name: string;
  concurrentUsers: number;
  durationSeconds: number;
  requests: number;
  failures: number;
  rateLimited: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  byFeature: Record<
    string,
    {
      requests: number;
      failures: number;
      rateLimited: number;
      p50Ms: number;
      p95Ms: number;
    }
  >;
  safetyStop: string | null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const percentile = (sorted: number[], p: number) =>
  sorted.length === 0
    ? 0
    : sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]!;

function cpuSnapshot() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    for (const v of Object.values(c.times)) total += v;
    idle += c.times.idle;
  }
  return { idle, total };
}

function readTemp(): number | null {
  try {
    const raw = readFileSync("/sys/class/thermal/thermal_zone0/temp", "utf8");
    const n = Number(raw.trim());
    return Number.isFinite(n) ? Math.round(n / 100) / 10 : null;
  } catch {
    return null;
  }
}

async function hostMetrics(prevCpu: { idle: number; total: number }, psCount: number) {
  const now = cpuSnapshot();
  const dTotal = now.total - prevCpu.total;
  const dIdle = now.idle - prevCpu.idle;
  const cpuPercent = dTotal > 0 ? Math.round((1 - dIdle / dTotal) * 1000) / 10 : 0;
  const free = os.freemem();
  const total = os.totalmem();
  return {
    at: new Date().toISOString(),
    cpuPercent,
    cpuCount: os.cpus().length,
    cpuTempC: readTemp(),
    totalMemMb: Math.round(total / 1048576),
    freeMemMb: Math.round(free / 1048576),
    usedMemPercent: Math.round(((total - free) / total) * 1000) / 10,
    loadAvg1: os.loadavg()[0],
    processRssMb: Math.round(process.memoryUsage().rss / 1048576),
    childProcesses: psCount,
    zram: "not readable from Windows host; NOVA ZRAM/swap untouched",
    hddSwap: "not readable from Windows host; no swap/SSH configuration changed",
    note: "Host metrics are from the Windows test laptop; cloudflared/SSH/NOVA services were not touched or restarted.",
  };
}

function logProc(tag: string, message: string) {
  console.log(`[soak ${new Date().toISOString()}] ${tag}: ${message}`);
}

async function main() {
  await assertDatabaseTarget({ url: DATABASE_URL, operation: "soak" });
  const matchId = readFileSync(".secrets/e2e-match-id.txt", "utf8").trim();
  const sql = postgres(DATABASE_URL, { max: 2 });
  const login = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!login.ok)
    throw new Error(
      `soak login failed: ${login.status} ${(await login.text()).slice(0, 120)}`,
    );
  const cookie = (login.headers.getSetCookie?.() ?? [])
    .map((c) => c.split(";")[0])
    .join("; ");
  const headers = (extra: Record<string, string> = {}) => ({
    origin: BASE,
    cookie,
    ...extra,
  });
  const outboxBefore = Number(
    (await sql`select count(*)::int as c from outbox_events where status = 'pending'`)[0]
      ?.c ?? 0,
  );
  const msgCountBefore = Number(
    (await sql`select count(*)::int as c from messages where match_id = ${matchId}`)[0]
      ?.c ?? 0,
  );

  let backupChild: ReturnType<typeof spawn> | null = null;
  const backupStarted = Date.now();
  backupChild = spawn(
    process.platform === "win32" ? "npx.cmd" : "npx",
    [
      "tsx",
      "scripts/chatmesh/backup.ts",
      "--kind=checkpoint",
      "--local-dir=.secrets/backups/soak-checkpoint",
      `--database-url=${DATABASE_URL}`,
    ],
    {
      stdio: "ignore",
      shell: process.platform === "win32",
      env: { ...process.env, CHATMESH_METRICS_OUT: ".secrets/soak-backup-metrics.json" },
    },
  );
  backupChild.on("exit", (code) => {
    logProc(
      "backup",
      `checkpoint backup exit=${code} durationMs=${Date.now() - backupStarted}`,
    );
    backupChild = null;
  });

  const progress: {
    startedAt: string;
    config: { base: string; soakSeconds: number; stages: typeof STAGES };
    stages: StageResult[];
    hostSamples: ReturnType<typeof hostMetrics> extends Promise<infer T> ? T[] : never[];
    safetyStops: string[];
    completed: boolean;
  } = {
    startedAt: new Date().toISOString(),
    config: { base: BASE, soakSeconds: SOAK_SECONDS, stages: STAGES },
    stages: [],
    hostSamples: [],
    safetyStops: [],
    completed: false,
  };
  const flush = () => writeFileSync(PROGRESS_FILE, JSON.stringify(progress, null, 2));
  flush();

  let prevCpu = cpuSnapshot();
  let lastHost = Date.now();
  let soakSamples: Sample[] = [];
  let soakTotalRequests = 0;
  let soakTotalRateLimited = 0;
  let soakTotalFailures = 0;
  let soakStarted = 0;
  let soakUsers = 50;
  let safetyStop: string | null = null;

  const monitor = setInterval(async () => {
    if (Date.now() - lastHost < 5000) return;
    lastHost = Date.now();
    const m = await hostMetrics(prevCpu, backupChild ? 1 : 0);
    prevCpu = cpuSnapshot();
    progress.hostSamples.push(m);
    if (progress.hostSamples.length > 500) progress.hostSamples.shift();
    if (m.cpuPercent > 95) {
      safetyStop = `auto-stop: CPU ${m.cpuPercent}% > 95%`;
      progress.safetyStops.push(safetyStop);
    }
    if (m.usedMemPercent > 94) {
      safetyStop = `auto-stop: host memory ${m.usedMemPercent}% > 94%`;
      progress.safetyStops.push(safetyStop);
    }
    flush();
  }, 1000);

  async function runOnce(userIndex: number, seq: number): Promise<Sample[]> {
    const samples: Sample[] = [];
    const mode = (userIndex + seq) % 9;
    const timed = async (
      feature: string,
      fn: () => Promise<Response>,
      okStatuses = [200],
    ) => {
      const t0 = performance.now();
      try {
        const r = await fn();
        const ok = okStatuses.includes(r.status);
        await r.arrayBuffer().catch(() => undefined);
        samples.push({
          feature,
          ms: performance.now() - t0,
          ok,
          rateLimited: r.status === 429,
          status: r.status,
        });
      } catch {
        samples.push({
          feature,
          ms: performance.now() - t0,
          ok: false,
          rateLimited: false,
          status: 0,
        });
      }
    };
    if (mode === 0) {
      await timed("authentication_session", () =>
        fetch(`${BASE}/api/auth/get-session`, { headers: headers() }),
      );
    } else if (mode === 1) {
      await timed("inbox", () => fetch(`${BASE}/chat`, { headers: headers() }));
    } else if (mode === 2) {
      const clientId = `soak-${Date.now()}-${userIndex}-${seq}`;
      await timed("message_send", () =>
        fetch(`${BASE}/api/chatmesh/messages`, {
          method: "POST",
          headers: headers({ "content-type": "application/json" }),
          body: JSON.stringify({ matchId, clientId, body: `soak ${userIndex}-${seq}` }),
        }),
      );
      // Offline queue replay / stable clientId idempotency.
      await timed("offline_queue_replay", () =>
        fetch(`${BASE}/api/chatmesh/messages`, {
          method: "POST",
          headers: headers({ "content-type": "application/json" }),
          body: JSON.stringify({ matchId, clientId, body: `soak ${userIndex}-${seq}` }),
        }),
      );
    } else if (mode === 3) {
      await timed("message_sync", () =>
        fetch(`${BASE}/api/chatmesh/sync?conversation=${matchId}&after=0`, {
          headers: headers(),
        }),
      );
    } else if (mode === 4) {
      await timed("receipts", () =>
        fetch(`${BASE}/api/chatmesh/receipts`, {
          method: "POST",
          headers: headers({ "content-type": "application/json" }),
          body: JSON.stringify({
            matchId,
            kind: seq % 2 === 0 ? "delivered" : "read",
            sequence: 1,
          }),
        }),
      );
    } else if (mode === 5) {
      await timed("receipts_read", () =>
        fetch(`${BASE}/api/chatmesh/receipts?matchId=${matchId}`, { headers: headers() }),
      );
    } else if (mode === 6) {
      await timed(
        "provider_routing",
        () =>
          fetch(`${BASE}/api/chatmesh/realtime/session/allocate`, {
            method: "POST",
            headers: headers({ "content-type": "application/json" }),
            body: JSON.stringify({
              providerId: "11111111-1111-4111-8111-111111111111",
              conversationId: matchId,
            }),
          }),
        [404, 200],
      );
    } else if (mode === 7) {
      await timed("health_probe", () => fetch(`${BASE}/api/readyz?probe=1`));
    } else {
      await timed("discover_matchmaking", () =>
        fetch(`${BASE}/discover`, { headers: headers() }),
      );
    }
    return samples;
  }

  async function runStage(
    name: string,
    users: number,
    seconds: number,
  ): Promise<StageResult> {
    const end = Date.now() + seconds * 1000;
    const all: Sample[] = [];
    let stopReason: string | null = null;
    const worker = async (idx: number) => {
      let seq = 0;
      while (Date.now() < end && !safetyStop) {
        const s = await runOnce(idx, seq++);
        all.push(...s);
        await sleep(20 + Math.floor(Math.random() * 30));
      }
    };
    await Promise.all(Array.from({ length: users }, (_, i) => worker(i)));
    if (safetyStop) stopReason = safetyStop;
    const durationSeconds = seconds;
    const rateLimited = all.filter((s) => s.rateLimited);
    const unsuccessful = all.filter((s) => !s.ok && !s.rateLimited);
    const msSorted = all
      .filter((s) => !s.rateLimited)
      .map((s) => s.ms)
      .sort((a, b) => a - b);
    const byFeature: StageResult["byFeature"] = {};
    for (const feature of [...new Set(all.map((s) => s.feature))]) {
      const list = all.filter((s) => s.feature === feature);
      const arr = list
        .filter((s) => !s.rateLimited)
        .map((s) => s.ms)
        .sort((a, b) => a - b);
      byFeature[feature] = {
        requests: list.length,
        failures: list.filter((s) => !s.ok && !s.rateLimited).length,
        rateLimited: list.filter((s) => s.rateLimited).length,
        p50Ms: Math.round(percentile(arr, 0.5)),
        p95Ms: Math.round(percentile(arr, 0.95)),
      };
    }
    const result: StageResult = {
      name,
      concurrentUsers: users,
      durationSeconds,
      requests: all.length,
      failures: unsuccessful.length,
      rateLimited: rateLimited.length,
      p50Ms: Math.round(percentile(msSorted, 0.5)),
      p95Ms: Math.round(percentile(msSorted, 0.95)),
      p99Ms: Math.round(percentile(msSorted, 0.99)),
      maxMs: Math.round(msSorted[msSorted.length - 1] ?? 0),
      byFeature,
      safetyStop: stopReason,
    };
    if (!stopReason && result.p95Ms > 15000) {
      safetyStop = `auto-stop: ${name} p95 ${result.p95Ms}ms > 15000ms`;
      progress.safetyStops.push(safetyStop);
      result.safetyStop = safetyStop;
    }
    if (
      !stopReason &&
      all.length > 0 &&
      result.failures / Math.max(1, all.length - result.rateLimited) > 0.2
    ) {
      safetyStop = `auto-stop: ${name} non-429 failure rate ${((100 * result.failures) / Math.max(1, all.length - result.rateLimited)).toFixed(1)}% > 20%`;
      progress.safetyStops.push(safetyStop);
      result.safetyStop = safetyStop;
    }
    progress.stages.push(result);
    flush();
    logProc(
      name,
      `requests=${result.requests} failures=${result.failures} rateLimited429=${result.rateLimited} p50=${result.p50Ms}ms p95=${result.p95Ms}ms p99=${result.p99Ms}ms`,
    );
    return result;
  }

  for (const stage of STAGES) {
    if (safetyStop) break;
    await runStage(`stage_${stage.users}_concurrent`, stage.users, stage.seconds);
  }
  if (!safetyStop) {
    soakUsers = 50;
    soakStarted = Date.now();
    const end = Date.now() + SOAK_SECONDS * 1000;
    let seq = 0;
    const counter = setInterval(() => {
      const elapsed = Math.max(1, (Date.now() - soakStarted) / 1000);
      const sliceRate = soakSamples.filter((s) => s.rateLimited).length;
      const sliceFail = soakSamples.filter((s) => !s.ok && !s.rateLimited).length;
      soakTotalRequests += soakSamples.length;
      soakTotalRateLimited += sliceRate;
      soakTotalFailures += sliceFail;
      logProc(
        "soak",
        `elapsed=${elapsed.toFixed(1)}s requests=${soakSamples.length} failures=${sliceFail} rateLimited429=${sliceRate}`,
      );
      soakSamples = [];
    }, 5000);
    const workers = Array.from({ length: soakUsers }, (_, i) =>
      (async () => {
        let local = 0;
        while (Date.now() < end && !safetyStop) {
          const s = await runOnce(i, seq++ + local++);
          soakSamples.push(...s);
          await sleep(20 + Math.floor(Math.random() * 30));
        }
      })(),
    );
    await Promise.all(workers);
    clearInterval(counter);
    // Count the final partial slice after the last interval flush.
    soakTotalRequests += soakSamples.length;
    soakTotalRateLimited += soakSamples.filter((s) => s.rateLimited).length;
    soakTotalFailures += soakSamples.filter((s) => !s.ok && !s.rateLimited).length;
  }
  clearInterval(monitor);
  if (backupChild) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        backupChild = null;
        resolve();
      }, 10000);
      backupChild?.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  // Post-run DB observations: outbox backlog, duplicates, monotonicity, cleanup metrics.
  const outboxRows =
    await sql`select status, count(*)::int as c from outbox_events group by status`;
  const outboxAfter = Number(outboxRows.find((r) => r.status === "pending")?.c ?? 0);
  const msgs =
    await sql`select client_id, sequence from messages where match_id = ${matchId} order by sequence`;
  const clientIds = msgs.map((m) => m.client_id).filter(Boolean);
  const duplicateClientIds = clientIds.length - new Set(clientIds).size;
  let contiguous = true;
  for (let i = 1; i < msgs.length; i++) {
    if (Number(msgs[i]!.sequence) <= Number(msgs[i - 1]!.sequence)) {
      contiguous = false;
      break;
    }
  }
  const backupMetrics = existsSync(".secrets/soak-backup-metrics.json")
    ? JSON.parse(readFileSync(".secrets/soak-backup-metrics.json", "utf8"))
    : null;
  const finalHost = await hostMetrics(prevCpu, 0);
  const result = {
    capturedAt: new Date().toISOString(),
    completed: !safetyStop,
    safetyStops: progress.safetyStops,
    config: progress.config,
    stages: progress.stages,
    soakStage: {
      name: "sustained_soak",
      concurrentUsers: soakUsers,
      plannedSeconds: SOAK_SECONDS,
      requestsObserved: soakTotalRequests,
      failures: soakTotalFailures,
      rateLimited429: soakTotalRateLimited,
      durationSeconds: soakStarted ? Math.round((Date.now() - soakStarted) / 1000) : 0,
    },
    checks: {
      messageCountBefore: msgCountBefore,
      messageCountAfter: msgs.length,
      duplicateClientIds,
      sequencesMonotonic: contiguous,
      outboxPendingBefore: outboxBefore,
      outboxPendingAfter: outboxAfter,
      outboxRows,
      backupCompleted: backupMetrics !== null,
      backupQueries: backupMetrics?.queries ?? null,
    },
    hostSummary: {
      samples: progress.hostSamples.length,
      maxCpuPercent: Math.max(0, ...progress.hostSamples.map((h) => h.cpuPercent)),
      maxUsedMemPercent: Math.max(
        0,
        ...progress.hostSamples.map((h) => h.usedMemPercent),
      ),
      first: progress.hostSamples[0] ?? null,
      last: finalHost,
      notes: [
        "No live Ably, Supabase or Neon stress traffic: all load goes to the local Next server and local PostgreSQL.",
        "Type indicators, realtime WebSocket provider switching and browser reconnection are covered by the gateway benchmark, unit/chaos tests and browser E2E; this local HTTP harness has no realtime gateway registered.",
        "Media upload/download to shared R2 was not exercised; no production storage writes.",
        "429 responses are reported separately as deliberate application rate limits (single shared test user/IP): auth 100/min/IP, message 120/h/user, session allocation and receipts limits. Non-429 failures are network/5xx errors and drive auto-stop.",
        "Auto-stop triggers: CPU>95%, host memory>94%, stage p95>15000ms or non-429 failure rate>20%. Triggers only stop harness traffic; no OS services are touched.",
        "NOVA SSH, cloudflared and existing system services were not modified, restarted or killed.",
      ],
    },
    featureCoverage: [
      "authentication_session",
      "inbox",
      "message_send",
      "offline_queue_replay",
      "message_sync",
      "receipts",
      "receipts_read",
      "provider_routing (admission lookup/no-provider path)",
      "health_probe",
      "discover_matchmaking",
      "background backup checkpoint",
    ],
    notExercisedHere: [
      "typing indicators over WebSocket (measured separately: 1 DB query on idle publish path)",
      "provider switching to a live alternative provider (no external stress permitted)",
      "media upload to shared R2",
      "login/logout per virtual user (shared session; sign-in rate-limited 10/min/IP)",
      "physical Android/WebView client",
    ],
  };
  writeFileSync(RESULTS_FILE, JSON.stringify(result, null, 2));
  progress.completed = true;
  flush();
  console.log(
    JSON.stringify(
      {
        completed: result.completed,
        stages: result.stages.map((s) => ({
          name: s.name,
          requests: s.requests,
          failures: s.failures,
          p95Ms: s.p95Ms,
        })),
        checks: result.checks,
        safetyStops: result.safetyStops,
      },
      null,
      2,
    ),
  );
  await sql.end();
}

main().catch((error) => {
  console.error("soak fatal:", error instanceof Error ? error.stack : error);
  process.exit(1);
});
