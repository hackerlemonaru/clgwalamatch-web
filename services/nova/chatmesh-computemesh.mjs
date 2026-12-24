#!/usr/bin/env node
/**
 * ChatMesh ComputeMesh Linux companion daemon (NOVA side).
 *
 * Persistent authenticated outbound TCP transport to the POCO Android
 * companion app. Loopback-only control API. Task state is durable in SQLite
 * (node:sqlite). No shell execution, no production DB credentials and no
 * provider control keys are ever forwarded to the phone.
 */
import net from "node:net";
import http from "node:http";
import os from "node:os";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import {
  PROTOCOL_VERSION,
  ReplayWindow,
  WORKLOADS,
  verifyEnvelope,
} from "./protocol.mjs";
import {
  ComputeMeshScheduler,
  DAEMON_VERSION,
  TaskStore,
} from "./computemesh-core.mjs";

const env = process.env;
const config = {
  nodeId: env.COMPUTEMESH_NODE_ID ?? "nova-computemesh",
  phoneNodeId: env.COMPUTEMESH_PHONE_NODE_ID ?? "poco-m6-5g-01",
  phoneHost: env.COMPUTEMESH_PHONE_HOST ?? "127.0.0.1",
  phonePort: Number(env.COMPUTEMESH_PHONE_PORT ?? 47800),
  controlHost: "127.0.0.1",
  controlPort: Number(env.COMPUTEMESH_CONTROL_PORT ?? 47810),
  statePath: env.COMPUTEMESH_STATE_PATH ?? "/var/lib/chatmesh/computemesh/state.sqlite",
  statusPath: env.COMPUTEMESH_STATUS_PATH ?? "/run/chatmesh/computemesh.json",
  maxWorkers: Number(env.COMPUTEMESH_MAX_WORKERS ?? 2),
  memoryBudgetMiB: Number(env.COMPUTEMESH_MEMORY_BUDGET_MIB ?? 320),
  recoveryStorageMiB: Number(env.COMPUTEMESH_RECOVERY_STORAGE_MIB ?? 250),
  leaseMs: Number(env.COMPUTEMESH_LEASE_MS ?? 15_000),
  tickMs: Number(env.COMPUTEMESH_TICK_MS ?? 100),
  pingMs: Number(env.COMPUTEMESH_PING_MS ?? 5_000),
  statusMs: Number(env.COMPUTEMESH_STATUS_MS ?? 2_000),
  storageMaxBytes: Number(env.COMPUTEMESH_STORAGE_MAX_BYTES ?? 8 * 1024 * 1024),
  hostGuardEnabled: env.COMPUTEMESH_HOST_GUARD !== "0",
  hostMemFloorMiB: Number(env.COMPUTEMESH_HOST_MEM_FLOOR_MIB ?? 300),
  hostMaxPsiMemory: Number(env.COMPUTEMESH_HOST_PSI_MEMORY_MAX ?? 20),
  tokenFile: env.COMPUTEMESH_TOKEN_FILE ?? "",
  token: env.COMPUTEMESH_TOKEN ?? "",
};

if (config.tokenFile && !config.token) {
  if (existsSync(config.tokenFile)) config.token = readFileSync(config.tokenFile, "utf8").trim();
}
if (!config.token || config.token.length < 16) {
  console.error("computemesh: COMPUTEMESH_TOKEN or COMPUTEMESH_TOKEN_FILE required (min 16 chars)");
  process.exit(2);
}
if (!Number.isInteger(config.phonePort) || config.phonePort < 1 || config.phonePort > 65535) {
  console.error("computemesh: invalid COMPUTEMESH_PHONE_PORT");
  process.exit(2);
}

const secret = config.token;
const store = new TaskStore(config.statePath, secret);
const scheduler = new ComputeMeshScheduler({
  store,
  secret,
  nodeId: config.nodeId,
  phoneNodeId: config.phoneNodeId,
  paused: store.getMeta("paused") === "1",
  draining: store.getMeta("draining") === "1",
  limits: {
    maxWorkers: Math.min(4, Math.max(1, config.maxWorkers)),
    memoryBudgetMiB: config.memoryBudgetMiB,
    recoveryStorageMiB: config.recoveryStorageMiB,
    leaseMs: config.leaseMs,
  },
});

let socket = null;
let connected = false;
let connecting = false;
let shuttingDown = false;
let reconnectDelayMs = 500;
let reconnectTimer = null;
let authFailing = false;
let immediateTickQueued = false;
let lastStatusWriteError = null;
const replayWindow = new ReplayWindow();
const daemonStats = {
  transportConnects: 0,
  transportDisconnects: 0,
  authFailures: 0,
  messagesIn: 0,
  messagesOut: 0,
  bytesIn: 0,
  bytesOut: 0,
  lastRttMs: null,
};

function log(message) {
  console.log(`computemesh[${new Date().toISOString()}]: ${message}`);
}

/** Reads bounded local host pressure metrics for the NOVA resource guard. */
function readHostMetrics() {
  let availableMemMiB = null;
  let memoryPsi10 = null;
  let rssMiB = null;
  let load1 = null;
  try {
    const meminfo = readFileSync("/proc/meminfo", "utf8");
    const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (match) availableMemMiB = Math.round((Number(match[1]) / 1024) * 10) / 10;
  } catch {
    // non-Linux test hosts: leave unknown
  }
  try {
    const psi = readFileSync("/proc/pressure/memory", "utf8");
    const match = psi.match(/^some avg10=([0-9.]+)/m);
    if (match) memoryPsi10 = Number(match[1]);
  } catch {
    // PSI optional
  }
  try {
    load1 = Math.round(os.loadavg()[0] * 100) / 100;
  } catch {
    // optional
  }
  try {
    rssMiB = Math.round((process.memoryUsage.rss() / 1048576) * 10) / 10;
  } catch {
    // optional
  }
  return { availableMemMiB, memoryPsi10, load1, rssMiB };
}

let hostMetrics = readHostMetrics();

function refreshHostGuard() {
  hostMetrics = readHostMetrics();
  if (!config.hostGuardEnabled) {
    scheduler.setHostGuard({});
    return;
  }
  const guard = scheduler.setHostGuard({
    availableMemMiB: hostMetrics.availableMemMiB,
    memoryPsi10: hostMetrics.memoryPsi10,
    load1: hostMetrics.load1,
    minAvailableMemMiB: config.hostMemFloorMiB,
    maxMemoryPsi10: config.hostMaxPsiMemory,
  });
  if (!guard.ok) scheduler.lastError = `host_guard:${guard.reason}`;
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ""));
  const b = Buffer.from(String(right ?? ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

function frame(envelope) {
  return `${JSON.stringify(envelope)}\n`;
}

async function sendEnvelope(envelope) {
  if (!socket || socket.destroyed || !socket.writable) throw new Error("transport_not_connected");
  const encoded = frame(envelope);
  await new Promise((resolve, reject) => {
    socket.write(encoded, (error) => {
      if (error) reject(error);
      else {
        daemonStats.messagesOut += 1;
        daemonStats.bytesOut += Buffer.byteLength(encoded, "utf8");
        resolve();
      }
    });
  });
}

scheduler.setSend(sendEnvelope);

/**
 * Dispatch immediately after a enqueue or completion instead of waiting for
 * the next polling tick. Coalesces bursts so many completions cannot start
 * overlapping ticks; failures are logged and the periodic tick remains the
 * safety net.
 */
function queueImmediateTick() {
  if (immediateTickQueued || shuttingDown) return;
  immediateTickQueued = true;
  setImmediate(() => {
    immediateTickQueued = false;
    if (shuttingDown) return;
    void scheduler.tick().catch((error) => {
      log(`tick failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;
  // Exponential backoff with bounded jitter prevents reconnect storms.
  const delay = Math.round(reconnectDelayMs * (0.75 + Math.random() * 0.5));
  reconnectDelayMs = Math.min(10_000, Math.round(reconnectDelayMs * 1.6));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectTransport();
  }, delay);
  reconnectTimer.unref?.();
}

function connectTransport() {
  if (shuttingDown || connecting || socket) return;
  connecting = true;
  const client = net.createConnection({ host: config.phoneHost, port: config.phonePort });
  client.setNoDelay(true);
  client.setKeepAlive(true, 5_000);
  let buffer = "";
  client.on("connect", async () => {
    connecting = false;
    socket = client;
    connected = true;
    authFailing = false;
    reconnectDelayMs = 500;
    daemonStats.transportConnects += 1;
    log(`connected to ${config.phoneHost}:${config.phonePort}`);
    await scheduler.onConnected();
  });
  client.on("data", async (chunk) => {
    daemonStats.bytesIn += chunk.length;
    buffer += chunk.toString("utf8");
    if (Buffer.byteLength(buffer, "utf8") > 8 * 1024 * 1024) {
      log("framing overflow; closing connection");
      client.destroy();
      return;
    }
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let envelope;
      try {
        envelope = JSON.parse(line);
      } catch {
        log("invalid JSON frame; closing connection");
        client.destroy();
        return;
      }
      const precheck = verifyEnvelope(envelope, secret, { replayWindow });
      if (!precheck.ok) {
        daemonStats.authFailures += 1;
        authFailing = true;
        scheduler.stats.authFailures += 1;
        log(`inbound authentication failed: ${precheck.reason}; closing transport`);
        client.destroy();
        return;
      }
      daemonStats.messagesIn += 1;
      const result = await scheduler.handleEnvelope(envelope);
      if (!result.ok) {
        log(`inbound rejected: ${result.reason}; closing transport`);
        client.destroy();
        return;
      }
      if (envelope.type === "hello_ack") {
        // Immediate tick after handshake so queued work starts without a full tick delay.
        await scheduler.tick();
      } else if (envelope.type === "task_result" || envelope.type === "task_error") {
        // A finished task frees a worker slot; start the next queued task now.
        queueImmediateTick();
      }
    }
  });
  client.on("error", (error) => {
    connecting = false;
    if (socket !== client) return;
    scheduler.lastError = `socket:${error.code ?? "error"}`;
  });
  client.on("close", async () => {
    connecting = false;
    if (socket === client) {
      socket = null;
      connected = false;
      daemonStats.transportDisconnects += 1;
      await scheduler.onDisconnected();
      if (authFailing) {
        scheduler.lastError = "authentication_failed_credential_revoked";
        reconnectDelayMs = Math.max(reconnectDelayMs, 2_000);
        log("reconnect delayed: authentication failed (check pairing token)");
      } else if (!shuttingDown) {
        log("transport closed; reconnecting");
      }
      scheduleReconnect();
    } else if (!shuttingDown && !socket && !reconnectTimer) {
      scheduleReconnect();
    }
  });
  const connectTimeout = setTimeout(() => {
    if (client.connecting) client.destroy(new Error("connect_timeout"));
  }, 4_000);
  connectTimeout.unref?.();
  client.once("connect", () => clearTimeout(connectTimeout));
  client.once("close", () => clearTimeout(connectTimeout));
}

function writeStatusFile() {
  try {
    mkdirSync(path.dirname(config.statusPath), { recursive: true });
    const status = {
      ...scheduler.status(),
      daemon: {
        version: DAEMON_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        pid: process.pid,
        transport: {
          type: "tcp",
          connected,
          connects: daemonStats.transportConnects,
          disconnects: daemonStats.transportDisconnects,
          authFailures: daemonStats.authFailures,
          messagesIn: daemonStats.messagesIn,
          messagesOut: daemonStats.messagesOut,
          bytesIn: daemonStats.bytesIn,
          bytesOut: daemonStats.bytesOut,
        },
        workloadsSupported: WORKLOADS,
        hostMetrics,
        hostGuard: scheduler.hostGuard,
        rssMiB: hostMetrics.rssMiB,
        tickMs: config.tickMs,
        memoryBudgetMiB: config.memoryBudgetMiB,
        recoveryStorageMiB: config.recoveryStorageMiB,
        paused: scheduler.paused,
        draining: scheduler.draining,
        shuttingDown,
        lastStatusWriteError,
      },
    };
    const temp = `${config.statusPath}.tmp-${process.pid}`;
    writeFileSync(temp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o644 });
    renameSync(temp, config.statusPath);
    lastStatusWriteError = null;
  } catch (error) {
    lastStatusWriteError = error instanceof Error ? error.code ?? "write_failed" : "write_failed";
  }
}

function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down (${reason})`);
  scheduler.stopped = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  writeStatusFile();
  try {
    if (socket && !socket.destroyed) socket.end();
  } catch {
    // ignore
  }
  setTimeout(() => {
    try {
      if (socket && !socket.destroyed) socket.destroy();
    } catch {
      // ignore
    }
    controlServer.close(() => undefined);
    try {
      store.close();
    } catch {
      // ignore
    }
    process.exit(0);
  }, 300).unref?.();
}

const controlServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/health" && req.method === "GET") {
      const status = scheduler.status();
      sendJson(res, 200, {
        ok: true,
        service: "chatmesh-computemesh",
        version: DAEMON_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        phoneConnected: status.connected,
        queued: status.queue.queued,
        paused: status.paused,
        draining: status.draining,
        shuttingDown,
      });
      return;
    }
    const auth = req.headers.authorization ?? "";
    const supplied = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!safeEqual(supplied, secret)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    if (url.pathname === "/status" && req.method === "GET") {
      sendJson(res, 200, { ok: true, status: scheduler.status(), daemon: daemonStats });
      return;
    }
    if (url.pathname === "/tasks" && req.method === "POST") {
      const body = await readJsonBody(req);
      const now = scheduler.now();
      const result = scheduler.enqueue({
        workload: body.workload,
        payload: body.payload ?? {},
        deadlineAt:
          typeof body.deadlineAt === "number" ? body.deadlineAt : now + 60_000,
        maxAttempts: typeof body.maxAttempts === "number" ? body.maxAttempts : undefined,
        idempotencyKey:
          typeof body.idempotencyKey === "string" && body.idempotencyKey.length <= 120
            ? body.idempotencyKey
            : undefined,
      });
      if (!result.ok) {
        sendJson(res, result.error === "queue_full" ? 429 : 400, { ok: false, error: result.error });
        return;
      }
      // Start eligible queued work immediately instead of waiting for the next tick.
      if (!result.duplicate) queueImmediateTick();
      sendJson(res, 201, { ok: true, task: result.task, duplicate: result.duplicate });
      return;
    }
    if (url.pathname === "/tasks/status" && req.method === "POST") {
      const body = await readJsonBody(req, 32 * 1024);
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((id) => typeof id === "string")
        : [];
      if (ids.length === 0 || ids.length > 200) {
        sendJson(res, 400, { ok: false, error: "ids_must_be_1_to_200" });
        return;
      }
      const result = scheduler.getTasks(ids);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    const taskMatch = url.pathname.match(/^\/tasks\/([A-Za-z0-9-]{4,80})$/);
    if (taskMatch && req.method === "GET") {
      const task = scheduler.getTask(taskMatch[1]);
      if (!task) {
        sendJson(res, 404, { ok: false, error: "not_found" });
        return;
      }
      sendJson(res, 200, { ok: true, task });
      return;
    }
    const cancelMatch = url.pathname.match(/^\/tasks\/([A-Za-z0-9-]{4,80})\/cancel$/);
    if (cancelMatch && req.method === "POST") {
      const result = await scheduler.cancelTask(cancelMatch[1]);
      sendJson(res, result.ok ? 200 : 404, result);
      return;
    }
    if (url.pathname === "/control" && req.method === "POST") {
      const body = await readJsonBody(req, 16 * 1024);
      const action = body.action;
      if (action === "pause") scheduler.setPaused(true);
      else if (action === "resume") scheduler.setPaused(false);
      else if (action === "drain") scheduler.setDraining(true);
      else if (action === "undrain") scheduler.setDraining(false);
      else if (action === "stop") {
        sendJson(res, 200, { ok: true, action, status: "stopping" });
        void shutdown("control_stop");
        return;
      } else {
        sendJson(res, 400, { ok: false, error: "unknown_action" });
        return;
      }
      await scheduler.tick();
      writeStatusFile();
      sendJson(res, 200, { ok: true, action, status: scheduler.status() });
      return;
    }
    sendJson(res, 404, { ok: false, error: "not_found" });
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 120) : "request_failed";
    sendJson(res, message === "body_too_large" ? 413 : 400, { ok: false, error: message });
  }
});

async function main() {
  await scheduler.recover();
  controlServer.listen(config.controlPort, config.controlHost, () => {
    log(`control API on http://${config.controlHost}:${config.controlPort}`);
  });
  controlServer.on("error", (error) => {
    log(`control API error: ${error.code ?? error.message}`);
    void shutdown("control_listen_error");
  });
  connectTransport();
  let lastPruneAt = 0;
  let lastHostSampleAt = 0;
  const tickTimer = setInterval(() => {
    if (shuttingDown) return;
    if (Date.now() - lastHostSampleAt >= 1_000) {
      lastHostSampleAt = Date.now();
      refreshHostGuard();
    }
    if (Date.now() - lastPruneAt > 60_000) {
      lastPruneAt = Date.now();
      try {
        store.pruneCompleted(24 * 60 * 60 * 1000, Date.now(), 500, config.storageMaxBytes);
      } catch (error) {
        log(`prune failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    void scheduler.tick().then(() => {
      if (scheduler.draining && scheduler.outstanding.size === 0 && scheduler.store.counts().queued === 0) {
        writeStatusFile();
      }
    });
  }, config.tickMs);
  const pingTimer = setInterval(() => {
    if (shuttingDown || !connected || !socket) return;
    void scheduler
      .send("ping", { at: Date.now() })
      .then(() => scheduler.tick())
      .catch(() => undefined);
  }, config.pingMs);
  const statusTimer = setInterval(writeStatusFile, config.statusMs);
  process.on("SIGTERM", () => {
    clearInterval(tickTimer);
    clearInterval(pingTimer);
    clearInterval(statusTimer);
    void shutdown("sigterm");
  });
  process.on("SIGINT", () => {
    clearInterval(tickTimer);
    clearInterval(pingTimer);
    clearInterval(statusTimer);
    void shutdown("sigint");
  });
  refreshHostGuard();
  writeStatusFile();
  log(
    `started node=${config.nodeId} phone=${config.phoneNodeId} target=${config.phoneHost}:${config.phonePort} workers=${Math.min(4, Math.max(1, config.maxWorkers))} memoryBudget=${config.memoryBudgetMiB}MiB tick=${config.tickMs}ms hostGuard=${config.hostGuardEnabled ? `on floor=${config.hostMemFloorMiB}MiB psi=${config.hostMaxPsiMemory}` : "off"}`,
  );
}

main().catch((error) => {
  log(`fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
