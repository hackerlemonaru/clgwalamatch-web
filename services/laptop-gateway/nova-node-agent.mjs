#!/usr/bin/env node
/**
 * NOVA node agent: collects bounded, sanitized host telemetry and posts it to
 * the ChatMesh telemetry ingest route. No database credentials and no shell
 * commands are used; all data comes from /proc, sysfs, a root-owned hardware
 * probe JSON and loopback HTTP health endpoints.
 *
 * Env:
 *   CHAT_API_BASE               default http://127.0.0.1:3101
 *   CHATMESH_NODE_NAME          default laptop-ws-gateway
 *   CHATMESH_LAPTOP_NODE_SECRET required (same as app server)
 *   NOVA_STATUS_PATH            default /run/nova-memory/status.json
 *   NOVA_HARDWARE_PATH          default /run/chatmesh/hardware.json
 *   NOVA_COMPUTEMESH_STATUS_PATH default /run/chatmesh/computemesh.json
 *   GATEWAY_HEALTH_URL          default http://127.0.0.1:8787/healthz
 *   LATENCY_URL                 default https://rest.ably.io/time
 *   AGENT_INTERVAL_MS           default 30000
 */
import { readFileSync, existsSync } from "node:fs";
import os from "node:os";
import { statfsSync } from "node:fs";

const API_BASE = (process.env.CHAT_API_BASE ?? "http://127.0.0.1:3101").replace(/\/$/, "");
const NODE_NAME = process.env.CHATMESH_NODE_NAME ?? "laptop-ws-gateway";
const SECRET = process.env.CHATMESH_LAPTOP_NODE_SECRET ?? "";
const STATUS_PATH = process.env.NOVA_STATUS_PATH ?? "/run/nova-memory/status.json";
const HARDWARE_PATH = process.env.NOVA_HARDWARE_PATH ?? "/run/chatmesh/hardware.json";
const COMPUTEMESH_STATUS_PATH =
  process.env.NOVA_COMPUTEMESH_STATUS_PATH ?? "/run/chatmesh/computemesh.json";
const GATEWAY_HEALTH_URL = process.env.GATEWAY_HEALTH_URL ?? "http://127.0.0.1:8787/healthz";
const LATENCY_URL = process.env.LATENCY_URL ?? "https://rest.ably.io/time";
const INTERVAL_MS = Math.max(5_000, Number(process.env.AGENT_INTERVAL_MS ?? 30_000) || 30_000);
const AGENT_VERSION = "1.0.0";

if (!SECRET) {
  console.error("nova-node-agent: CHATMESH_LAPTOP_NODE_SECRET is required");
  process.exit(1);
}

function round(value, digits = 2) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function memInfo() {
  const out = {};
  try {
    for (const line of readFileSync("/proc/meminfo", "utf8").split("\n")) {
      const m = line.match(/^(\w+):\s+(\d+)/);
      if (m) out[m[1]] = Number(m[2]);
    }
  } catch {
    // fall through to os totals
  }
  const totalMiB = out.MemTotal ? Math.round(out.MemTotal / 1024) : Math.round(os.totalmem() / 1048576);
  const availableMiB = out.MemAvailable
    ? Math.round(out.MemAvailable / 1024)
    : Math.round(os.freemem() / 1048576);
  const swapTotalMiB = out.SwapTotal ? Math.round(out.SwapTotal / 1024) : 0;
  const swapFreeMiB = out.SwapFree ? Math.round(out.SwapFree / 1024) : 0;
  return {
    totalMiB,
    availableMiB,
    swapUsedMiB: Math.max(0, swapTotalMiB - swapFreeMiB),
  };
}

function psi(resource) {
  try {
    for (const line of readFileSync(`/proc/pressure/${resource}`, "utf8").split("\n")) {
      if (line.startsWith("some ")) {
        const m = line.match(/avg10=([\d.]+)/);
        if (m) return Number(m[1]);
      }
    }
  } catch {
    // kernels without PSI
  }
  return 0;
}

function cpuTemperatureC() {
  let best = null;
  const candidates = [];
  try {
    // Explicitly known sysfs hwmon inputs; avoid scanning arbitrary paths.
    for (let i = 0; i < 8; i += 1) {
      for (const name of ["temp1_input", "temp2_input", "temp3_input"]) {
        const file = `/sys/class/hwmon/hwmon${i}/${name}`;
        if (!existsSync(file)) continue;
        const raw = Number(readFileSync(file, "utf8").trim());
        if (Number.isFinite(raw)) {
          const c = raw / 1000;
          if (c > -20 && c < 120) candidates.push(c);
        }
      }
    }
  } catch {
    // ignore
  }
  if (candidates.length > 0) best = Math.max(...candidates);
  return best === null ? null : round(best, 1);
}

function hardware() {
  const hw = readJson(HARDWARE_PATH) ?? {};
  const health =
    hw.smartHealth === "PASSED" || hw.smartHealth === "FAILED" ? hw.smartHealth : "unknown";
  const n = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  return {
    smartHealth: health,
    temperatureC: n(hw.temperatureC) ?? cpuTemperatureC(),
    reallocatedSectors: n(hw.reallocatedSectors),
    pendingSectors: n(hw.pendingSectors),
    crcErrors: n(hw.crcErrors),
  };
}

function disk() {
  try {
    const s = statfsSync("/");
    const total = (s.blocks * s.bsize) / 1024 ** 3;
    const free = (s.bavail * s.bsize) / 1024 ** 3;
    return {
      diskTotalGiB: round(total, 1),
      diskUsedGiB: round(Math.max(0, total - free), 1),
      diskFreeGiB: round(free, 1),
    };
  } catch {
    return { diskTotalGiB: 0, diskUsedGiB: 0, diskFreeGiB: 0 };
  }
}

async function fetchJson(url, timeoutMs) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, status: res.status, body: null };
    return { ok: true, status: res.status, body: await res.json() };
  } catch (error) {
    return { ok: false, status: 0, body: null, error: String(error).slice(0, 120) };
  }
}

async function measureLatency() {
  const start = performance.now();
  try {
    const res = await fetch(LATENCY_URL, {
      method: "GET",
      signal: AbortSignal.timeout(4_000),
      headers: { "user-agent": "chatmesh-nova-agent/1.0" },
    });
    await res.arrayBuffer().catch(() => undefined);
    return { ok: res.status < 500, latencyMs: round(performance.now() - start, 1) };
  } catch {
    return { ok: false, latencyMs: null };
  }
}

function computeMeshSummary(capturedAt) {
  const status = readJson(COMPUTEMESH_STATUS_PATH);
  if (!status || typeof status !== "object") return null;
  const statusMs = Date.parse(String(status.capturedAt ?? ""));
  const fresh = Number.isFinite(statusMs) && Math.abs(capturedAt.getTime() - statusMs) <= 15_000;
  const phone = status.phoneTelemetry && typeof status.phoneTelemetry === "object" ? status.phoneTelemetry : {};
  const queue = status.queue && typeof status.queue === "object" ? status.queue : {};
  const stats = status.stats && typeof status.stats === "object" ? status.stats : {};
  const bounded = (value, min, max, integer = false) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    const clamped = Math.min(max, Math.max(min, n));
    return integer ? Math.round(clamped) : round(clamped, 2);
  };
  const nullableString = (value, max) =>
    typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
  return {
    connected: fresh && status.connected === true,
    fresh,
    paused: status.paused === true,
    draining: status.draining === true,
    effectiveWorkers: bounded(status.effectiveWorkers, 0, 8, true),
    throttleReason: nullableString(status.throttleReason, 64),
    queueQueued: bounded(queue.queued, 0, 1_000_000, true),
    queueOutstanding: bounded(status.outstanding, 0, 1_000_000, true),
    batteryTempC: bounded(phone.batteryTempC, -20, 100),
    thermalStatus: bounded(phone.thermalStatus, 0, 6, true),
    availableMemMiB: bounded(phone.availableMemMiB, 0, 1_000_000),
    freeStorageMiB: bounded(phone.freeStorageMiB, 0, 10_000_000),
    rttMs: bounded(phone.rttMs, 0, 60_000),
    workedCompleted: bounded(stats.completed, 0, 2_000_000_000, true),
    workedFailed: bounded(stats.failed, 0, 2_000_000_000, true),
    workedRetried: bounded(stats.retried, 0, 2_000_000_000, true),
    staleResultsIgnored: bounded(stats.staleResultsIgnored, 0, 2_000_000_000, true),
    authFailures: bounded(status.authFailures, 0, 2_000_000_000, true),
  };
}

async function collect() {
  const mem = memInfo();
  const status = readJson(STATUS_PATH);
  const capturedAt = new Date();
  const statusAgeSeconds = status?.timestamp
    ? Math.max(0, Math.round(capturedAt.getTime() / 1000 - Number(status.timestamp)))
    : null;
  const metrics = status?.metrics ?? {};
  const availableMiB = Number.isFinite(metrics.available_mib)
    ? Math.round(metrics.available_mib)
    : mem.availableMiB;
  const totalMiB = Number.isFinite(metrics.total_mib) ? Math.round(metrics.total_mib) : mem.totalMiB;
  const swapUsedMiB = Number.isFinite(metrics.swap_used_mib)
    ? Math.round(metrics.swap_used_mib)
    : mem.swapUsedMiB;
  const memoryPsi = Number.isFinite(metrics.memory_psi) ? metrics.memory_psi : psi("memory");
  const ioPsi = Number.isFinite(metrics.io_psi) ? metrics.io_psi : psi("io");
  const cpuPsi = Number.isFinite(metrics.cpu_psi) ? metrics.cpu_psi : psi("cpu");
  const statusFresh = statusAgeSeconds !== null && statusAgeSeconds <= 300;
  const mode = statusFresh && ["normal", "warning", "high", "critical"].includes(status?.mode)
    ? status.mode
    : availableMiB < 350
      ? "critical"
      : availableMiB < 650
        ? "high"
        : availableMiB < 1000
          ? "warning"
          : "normal";
  const deferOptionalJobs = statusFresh
    ? status.defer_optional_jobs === true
    : availableMiB < 1000;
  const reduceNewWorkloads = statusFresh
    ? status.reduce_new_workloads === true
    : availableMiB < 350;

  const [gateway, latency, api] = await Promise.all([
    fetchJson(GATEWAY_HEALTH_URL, 1_500),
    measureLatency(),
    fetchJson(`${API_BASE}/api/healthz`, 1_500),
  ]);
  const load = os.loadavg();
  const hw = hardware();
  const diskInfo = disk();
  const gatewayBody = gateway.body ?? {};
  const networkOnline = latency.ok;
  const computeMesh = computeMeshSummary(capturedAt);
  const computeMeshWorkload = computeMesh
    ? {
        name: "computemesh",
        status:
          computeMesh.fresh && computeMesh.connected && !computeMesh.paused && !computeMesh.draining &&
          (computeMesh.effectiveWorkers ?? 0) > 0
            ? "active"
            : computeMesh.fresh && (computeMesh.paused || computeMesh.draining || computeMesh.throttleReason)
              ? "deferred"
              : "inactive",
        detail: computeMesh.fresh
          ? computeMesh.connected
            ? `${computeMesh.effectiveWorkers ?? 0} workers, queue ${computeMesh.queueQueued ?? 0}${computeMesh.throttleReason ? `, ${computeMesh.throttleReason}` : ""}`.slice(0, 160)
            : "companion not connected"
          : "computemesh status stale or absent",
      }
    : { name: "computemesh", status: "inactive", detail: "companion daemon not installed/running" };

  telemetrySequence = Math.max(telemetrySequence + 1, Math.floor(capturedAt.getTime() / 1000));
  const payload = {
    capturedAt: capturedAt.toISOString(),
    sequence: telemetrySequence,
    agentVersion: AGENT_VERSION,
    node: NODE_NAME,
    nova: {
      mode,
      availableMiB,
      totalMiB,
      swapUsedMiB,
      memoryPsi: round(Number(memoryPsi) || 0, 2),
      ioPsi: round(Number(ioPsi) || 0, 2),
      cpuPsi: round(Number(cpuPsi) || 0, 2),
      deferOptionalJobs,
      reduceNewWorkloads,
      statusAgeSeconds: statusAgeSeconds === null ? 86_400 : Math.min(86_400, statusAgeSeconds),
    },
    system: {
      load1: round(load[0] ?? 0),
      load5: round(load[1] ?? 0),
      load15: round(load[2] ?? 0),
      cpuCount: os.cpus().length,
      cpuTempC: hw.temperatureC,
      ramTotalMiB: totalMiB,
      ramAvailableMiB: availableMiB,
      ...diskInfo,
      uptimeSeconds: Math.round(os.uptime()),
    },
    hardware: hw,
    network: {
      online: networkOnline,
      latencyMs: latency.latencyMs,
      gatewayReachable: gateway.ok === true,
      dnsOk: networkOnline,
    },
    gateway: gateway.ok
      ? {
          connections: Math.max(0, Math.round(Number(gatewayBody.connections) || 0)),
          rssMiB: Math.max(0, Math.round(Number(gatewayBody.memoryRssMiB) || 0)),
          uptimeSeconds: Math.max(0, Math.round(Number(gatewayBody.uptimeSeconds) || 0)),
          publishCount: Math.max(0, Math.round(Number(gatewayBody.publishes) || 0)),
        }
      : {
          connections: 0,
          rssMiB: 0,
          uptimeSeconds: 0,
          publishCount: 0,
        },
    workloads: [
      {
        name: "websocket-gateway",
        status: gateway.ok ? "active" : "failed",
        detail: gateway.ok ? `${gatewayBody.connections ?? 0} connections` : "health check failed",
      },
      {
        name: "node-agent",
        status: "active",
        detail: `controller mode ${mode}${statusFresh ? "" : " (status file stale)"}`,
      },
      {
        name: "local-api",
        status: api.ok ? "active" : "inactive",
        detail: api.ok ? "healthz 200" : "not reachable",
      },
      computeMeshWorkload,
    ],
  };
  if (computeMesh) payload.computeMesh = computeMesh;
  return payload;
}

async function send(payload) {
  const res = await fetch(`${API_BASE}/api/chatmesh/node/telemetry`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${SECRET}`,
      "x-chatmesh-node": NODE_NAME,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8_000),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    // ignore non-json
  }
  if (!res.ok) {
    // 409 STALE_TELEMETRY / DUPLICATE_TELEMETRY: replay protection; do not
    // retry the same sequence (the next cycle uses a fresh one).
    const code = body && typeof body === "object" ? body.code : undefined;
    console.error(
      `telemetry rejected: HTTP ${res.status} ${code ?? ""} ${JSON.stringify(body).slice(0, 180)}`,
    );
    return false;
  }
  return true;
}

let telemetrySequence = 0;
let stopping = false;
process.on("SIGTERM", () => {
  stopping = true;
});
process.on("SIGINT", () => {
  stopping = true;
});

console.log(`nova-node-agent started: node=${NODE_NAME} api=${API_BASE} interval=${INTERVAL_MS}ms`);
while (!stopping) {
  const started = Date.now();
  try {
    const payload = await collect();
    const ok = await send(payload);
    if (ok) {
      console.log(
        `telemetry sent: mode=${payload.nova.mode} avail=${payload.nova.availableMiB}MiB ` +
          `gw=${payload.network.gatewayReachable ? payload.gateway.connections : "down"} ` +
          `lat=${payload.network.latencyMs ?? "?"}ms`,
      );
    }
  } catch (error) {
    console.error(`telemetry cycle failed: ${String(error).slice(0, 200)}`);
  }
  const wait = Math.max(1000, INTERVAL_MS - (Date.now() - started));
  await new Promise((resolve) => setTimeout(resolve, wait));
}
process.exit(0);
