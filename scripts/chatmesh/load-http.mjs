#!/usr/bin/env node
/**
 * Lightweight HTTP load probe for the staging Next.js server. Measures
 * unauthenticated health endpoints only; chat core latency is measured by
 * bench-core against the same staging DB.
 *
 * Env:
 *   TARGET_URL     default http://127.0.0.1:3101
 *   LOAD_USERS     default "50,100,250,500"
 *   REQUESTS_PER_USER default 4
 *   LOAD_OUT       optional JSON output path
 */
import { writeFileSync } from "node:fs";

const TARGET = (process.env.TARGET_URL ?? "http://127.0.0.1:3101").replace(/\/$/, "");
const LEVELS = (process.env.LOAD_USERS ?? "50,100,250,500")
  .split(",")
  .map((v) => Number(v.trim()))
  .filter((v) => Number.isFinite(v) && v > 0);
const REQS = Math.max(1, Number(process.env.REQUESTS_PER_USER ?? 4) || 4);
const OUT = process.env.LOAD_OUT ?? "";

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}
function summary(values) {
  return {
    count: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    max: percentile(values, 100),
    avg:
      values.length > 0
        ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100
        : null,
  };
}

async function one(path) {
  const started = performance.now();
  try {
    const res = await fetch(`${TARGET}${path}`, { signal: AbortSignal.timeout(15_000) });
    await res.arrayBuffer().catch(() => undefined);
    return { ok: res.ok, status: res.status, ms: performance.now() - started };
  } catch {
    return { ok: false, status: 0, ms: performance.now() - started };
  }
}

const results = [];
for (const users of LEVELS) {
  const paths = ["/api/healthz", "/api/readyz?probe=1"];
  const latencies = { healthz: [], readyz: [] };
  let failed = 0;
  const start = performance.now();
  let cursor = 0;
  const workers = Array.from({ length: users }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= users * REQS) return;
      const path = paths[index % paths.length];
      const r = await one(path);
      if (!r.ok) failed += 1;
      latencies[path.includes("readyz") ? "readyz" : "healthz"].push(r.ms);
    }
  });
  await Promise.all(workers);
  const durationMs = Math.round(performance.now() - start);
  const result = {
    concurrentUsers: users,
    requests: users * REQS,
    failed,
    durationMs,
    requestsPerSec:
      Math.round(((users * REQS - failed) / Math.max(1, durationMs)) * 1000 * 100) / 100,
    healthzLatencyMs: summary(latencies.healthz),
    readyzProbeLatencyMs: summary(latencies.readyz),
  };
  results.push(result);
  console.log(
    `users=${users} reqs=${result.requests} failed=${failed} healthzP95=${result.healthzLatencyMs.p95}ms ` +
      `readyzP95=${result.readyzProbeLatencyMs.p95}ms rps=${result.requestsPerSec}`,
  );
}
const output = { generatedAt: new Date().toISOString(), target: TARGET, results };
if (OUT) writeFileSync(OUT, JSON.stringify(output, null, 2));
process.exit(0);
