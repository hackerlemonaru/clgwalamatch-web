/**
 * ComputeMesh adaptive scheduler core (shared by daemon and failure tests).
 *
 * No unrestricted shell execution, no database master credentials and no
 * provider control keys are accepted in task payloads. Tasks are stateless,
 * idempotent, lease-bound and fenced. A phone is always an auxiliary node:
 * ChatMesh canonical chat ACKs never depend on these tasks.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  PROTOCOL_VERSION,
  ReplayWindow,
  WORKLOADS,
  createEnvelope,
  validateTaskOffer,
  validateWorkloadPayload,
  verifyEnvelope,
} from "./protocol.mjs";
import { evaluateComputeAdmission, ADMISSION_WORKLOADS } from "./admission.mjs";

export const DAEMON_VERSION = "1.1.0";

/** Workloads whose payload/result can contain private media or backup data. */
export const SENSITIVE_WORKLOADS = new Set([
  "backup-checksum",
  "backup-compress",
  "backup-encrypt",
  "backup-store",
  "image-process",
]);
const SENSITIVE_FIELDS = new Set([
  "dataBase64",
  "keyBase64",
  "ivBase64",
  "key",
  "secret",
  "token",
  "password",
]);

function redactSensitive(value, depth = 0) {
  if (depth > 8) return "[redacted]";
  if (Array.isArray(value)) return value.map((item) => redactSensitive(item, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = SENSITIVE_FIELDS.has(key) ? "[redacted]" : redactSensitive(child, depth + 1);
    }
    return out;
  }
  return value;
}

export function isSensitiveWorkload(workload) {
  return SENSITIVE_WORKLOADS.has(workload);
}

/** Pure admission snapshot used by daemon status and registry admission. */
export function buildAdmissionSnapshot(input, options = {}) {
  return evaluateComputeAdmission(input, options);
}

export const DEFAULT_LIMITS = {
  maxWorkers: 2,
  minWorkers: 1,
  memoryBudgetMiB: 320,
  recoveryStorageMiB: 250,
  maxAttempts: 3,
  leaseMs: 15_000,
  heartbeatStaleMs: 10_000,
  offerTimeoutMs: 5_000,
  maxResultBytes: 2 * 1024 * 1024,
  maxQueue: 500,
  thermalSoftC: 38,
  thermalHardC: 43,
  thermalSevereStatus: 3,
  memorySoftMiB: 400,
  memoryHardMiB: 200,
  storageSoftMiB: 1024,
  storageHardMiB: 512,
  rttSoftMs: 1500,
};

/**
 * Pure host resource guard used by the NOVA companion daemon. The daemon
 * samples /proc/meminfo, /proc/pressure/memory and /proc/loadavg; dispatch
 * pauses when NOVA itself is under pressure so optional phone work can never
 * push the laptop into swap or starve mandatory services.
 */
export function evaluateHostGuard(input = {}) {
  const availableMemMiB =
    typeof input.availableMemMiB === "number" && Number.isFinite(input.availableMemMiB)
      ? input.availableMemMiB
      : null;
  const memoryPsi10 =
    typeof input.memoryPsi10 === "number" && Number.isFinite(input.memoryPsi10)
      ? input.memoryPsi10
      : null;
  const load1 =
    typeof input.load1 === "number" && Number.isFinite(input.load1) ? input.load1 : null;
  const minAvailableMemMiB =
    typeof input.minAvailableMemMiB === "number" && Number.isFinite(input.minAvailableMemMiB)
      ? input.minAvailableMemMiB
      : 300;
  const maxMemoryPsi10 =
    typeof input.maxMemoryPsi10 === "number" && Number.isFinite(input.maxMemoryPsi10)
      ? input.maxMemoryPsi10
      : 20;
  if (availableMemMiB !== null && availableMemMiB < minAvailableMemMiB) {
    return {
      ok: false,
      reason: "host_memory_low",
      availableMemMiB,
      memoryPsi10,
      load1,
      minAvailableMemMiB,
      maxMemoryPsi10,
    };
  }
  if (memoryPsi10 !== null && memoryPsi10 >= maxMemoryPsi10) {
    return {
      ok: false,
      reason: "host_memory_psi_high",
      availableMemMiB,
      memoryPsi10,
      load1,
      minAvailableMemMiB,
      maxMemoryPsi10,
    };
  }
  return {
    ok: true,
    reason: null,
    availableMemMiB,
    memoryPsi10,
    load1,
    minAvailableMemMiB,
    maxMemoryPsi10,
  };
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function sanitizeTelemetry(input) {
  const raw = input && typeof input === "object" ? input : {};
  const appStates = [
    "active",
    "paused",
    "draining",
    "stopped",
    "paused_thermal",
    "paused_memory",
    "paused_storage",
  ];
  return {
    batteryTempC:
      raw.batteryTempC === null || raw.batteryTempC === undefined
        ? null
        : clamp(raw.batteryTempC, -20, 100, null),
    batteryLevel:
      raw.batteryLevel === null || raw.batteryLevel === undefined
        ? null
        : clamp(raw.batteryLevel, 0, 100, null),
    charging: typeof raw.charging === "boolean" ? raw.charging : null,
    thermalStatus:
      raw.thermalStatus === null || raw.thermalStatus === undefined
        ? null
        : clamp(raw.thermalStatus, 0, 6, null),
    availableMemMiB:
      raw.availableMemMiB === null || raw.availableMemMiB === undefined
        ? null
        : clamp(raw.availableMemMiB, 0, 1_000_000, null),
    totalMemMiB:
      raw.totalMemMiB === null || raw.totalMemMiB === undefined
        ? null
        : clamp(raw.totalMemMiB, 0, 1_000_000, null),
    freeStorageMiB:
      raw.freeStorageMiB === null || raw.freeStorageMiB === undefined
        ? null
        : clamp(raw.freeStorageMiB, 0, 10_000_000, null),
    rttMs:
      raw.rttMs === null || raw.rttMs === undefined ? null : clamp(raw.rttMs, 0, 60_000, null),
    cpuLoadPercent:
      raw.cpuLoadPercent === null || raw.cpuLoadPercent === undefined
        ? null
        : clamp(raw.cpuLoadPercent, 0, 100, null),
    workerCount:
      raw.workerCount === null || raw.workerCount === undefined
        ? null
        : clamp(raw.workerCount, 0, 16, null),
    queueDepth:
      raw.queueDepth === null || raw.queueDepth === undefined
        ? null
        : clamp(raw.queueDepth, 0, 10_000, null),
    appState: appStates.includes(raw.appState) ? raw.appState : "active",
    screenOn: typeof raw.screenOn === "boolean" ? raw.screenOn : null,
    recoveryBytes:
      raw.recoveryBytes === null || raw.recoveryBytes === undefined
        ? null
        : clamp(raw.recoveryBytes, 0, 10_000_000_000, null),
  };
}

export class TaskStore {
  constructor(filePath, secret = "") {
    this.filePath = filePath;
    this.secret = typeof secret === "string" && secret.length >= 16 ? secret : "";
    if (filePath !== ":memory:") mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        workload TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        lease_until INTEGER,
        deadline_at INTEGER NOT NULL,
        fencing_token TEXT,
        available_at INTEGER NOT NULL,
        result_json TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_status_available_idx ON tasks(status, available_at);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  close() {
    this.db.close();
  }

  sensitiveKey() {
    if (!this.secret) return null;
    return createHash("sha256")
      .update(`chatmesh-computemesh-taskstore-v1:${this.secret}`)
      .digest();
  }

  encryptEnvelope(plaintext) {
    const key = this.sensitiveKey();
    if (!key) return null;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
      __cwmEnc: "v1",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      data: data.toString("base64"),
    });
  }

  decryptEnvelope(encoded) {
    let parsed;
    try {
      parsed = JSON.parse(encoded);
    } catch {
      return null;
    }
    if (!parsed || parsed.__cwmEnc !== "v1") return null;
    const key = this.sensitiveKey();
    if (!key) throw new Error("task_payload_key_unavailable");
    const iv = Buffer.from(String(parsed.iv ?? ""), "base64");
    const tag = Buffer.from(String(parsed.tag ?? ""), "base64");
    const data = Buffer.from(String(parsed.data ?? ""), "base64");
    if (iv.length !== 12 || tag.length !== 16) throw new Error("task_payload_corrupt");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  }

  encodeStoredPayload(workload, payload) {
    const json = JSON.stringify(payload ?? {});
    if (!isSensitiveWorkload(workload)) return json;
    if (this.secret) return this.encryptEnvelope(json);
    return JSON.stringify({
      redacted: true,
      ephemeralInput: true,
      originalBytes: Buffer.byteLength(json, "utf8"),
      payload: redactSensitive(payload ?? {}),
    });
  }

  encodeStoredResult(workload, result) {
    const json = JSON.stringify(result ?? {});
    if (!isSensitiveWorkload(workload)) return json;
    if (this.secret) return this.encryptEnvelope(json);
    return JSON.stringify({
      resultRedacted: true,
      ephemeralResult: true,
      originalBytes: Buffer.byteLength(json, "utf8"),
      result: redactSensitive(result ?? {}),
    });
  }

  readPayload(task) {
    if (!task) return {};
    const encoded = task.payload_json;
    let parsed;
    try {
      parsed = JSON.parse(encoded);
    } catch {
      throw new Error("task_payload_corrupt");
    }
    if (parsed && parsed.__cwmEnc === "v1") {
      const plain = this.decryptEnvelope(encoded);
      return JSON.parse(plain);
    }
    if (parsed && parsed.redacted === true) {
      throw new Error("task_payload_redacted");
    }
    return parsed;
  }

  readResult(task) {
    if (!task?.result_json) return null;
    try {
      const parsed = JSON.parse(task.result_json);
      if (parsed && parsed.__cwmEnc === "v1") {
        const plain = this.decryptEnvelope(task.result_json);
        return JSON.parse(plain);
      }
      if (parsed && parsed.resultRedacted === true) {
        return { ...parsed.result, resultRedacted: true };
      }
      return parsed;
    } catch {
      return { resultUnavailable: true };
    }
  }

  enqueue(input) {
    const now = input.now ?? Date.now();
    const existing = input.idempotencyKey
      ? this.db
          .prepare("SELECT * FROM tasks WHERE idempotency_key = ?")
          .get(input.idempotencyKey)
      : null;
    if (existing) return { task: existing, duplicate: true };
    const id = input.id ?? randomUUID();
    const deadlineAt =
      typeof input.deadlineAt === "number" && Number.isFinite(input.deadlineAt)
        ? input.deadlineAt
        : now + 60_000;
    this.db
      .prepare(
        `INSERT INTO tasks (id, idempotency_key, workload, payload_json, status, attempts,
          max_attempts, deadline_at, available_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.idempotencyKey ?? null,
        input.workload,
        this.encodeStoredPayload(input.workload, input.payload ?? {}),
        clamp(input.maxAttempts, 1, 10, 3),
        deadlineAt,
        now,
        now,
        now,
      );
    return { task: this.get(id), duplicate: false };
  }

  get(id) {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) ?? null;
  }

  update(id, fields) {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const sets = keys.map((key) => `${key} = ?`).join(", ");
    this.db
      .prepare(`UPDATE tasks SET ${sets} WHERE id = ?`)
      .run(...keys.map((key) => fields[key]), id);
  }

  queuedReady(now, limit) {
    return this.db
      .prepare(
        `SELECT * FROM tasks WHERE status = 'queued' AND available_at <= ?
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(now, limit);
  }

  nonTerminal() {
    return this.db
      .prepare(
        `SELECT * FROM tasks WHERE status IN ('queued','offered','executing') ORDER BY created_at ASC`,
      )
      .all();
  }

  counts() {
    const rows = this.db.prepare("SELECT status, COUNT(*) AS c FROM tasks GROUP BY status").all();
    const out = { queued: 0, offered: 0, executing: 0, completed: 0, failed: 0, cancelled: 0 };
    for (const row of rows) out[row.status] = Number(row.c);
    return out;
  }

  storageBytes() {
    const row = this.db
      .prepare(
        `SELECT coalesce(sum(length(payload_json) + coalesce(length(result_json), 0) + coalesce(length(error), 0)), 0) AS bytes FROM tasks`,
      )
      .get();
    return Number(row?.bytes ?? 0);
  }

  pruneCompleted(olderThanMs, now, keepMax = 500, maxStorageBytes = 8 * 1024 * 1024) {
    this.db
      .prepare(
        `DELETE FROM tasks WHERE status IN ('completed','failed','cancelled') AND updated_at < ?`,
      )
      .run(now - olderThanMs);
    const terminal = this.db
      .prepare(
        `SELECT id FROM tasks WHERE status IN ('completed','failed','cancelled')
         ORDER BY updated_at DESC LIMIT -1 OFFSET ?`,
      )
      .all(keepMax);
    for (const row of terminal) {
      this.db.prepare("DELETE FROM tasks WHERE id = ?").run(row.id);
    }
    // Byte-based bound: remove oldest terminal rows until under the limit.
    let bytes = this.storageBytes();
    if (bytes <= maxStorageBytes) return { bytes, deleted: 0 };
    const oldest = this.db
      .prepare(
        `SELECT id, length(payload_json) + coalesce(length(result_json), 0) + coalesce(length(error), 0) AS size
           FROM tasks WHERE status IN ('completed','failed','cancelled')
          ORDER BY updated_at ASC`,
      )
      .all();
    let deleted = 0;
    for (const row of oldest) {
      if (bytes <= maxStorageBytes) break;
      this.db.prepare("DELETE FROM tasks WHERE id = ?").run(row.id);
      bytes -= Number(row.size ?? 0);
      deleted += 1;
    }
    return { bytes: Math.max(0, bytes), deleted };
  }

  getMeta(key) {
    return this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
  }

  setMeta(key, value) {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, String(value));
  }
}

export class ComputeMeshScheduler {
  constructor(options) {
    if (!options?.secret) throw new Error("computemesh_secret_required");
    this.store = options.store;
    this.secret = options.secret;
    this.phoneNodeId = options.phoneNodeId ?? "poco-m6-5g-01";
    this.nodeId = options.nodeId ?? "nova-computemesh";
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
    this.now = options.now ?? (() => Date.now());
    this.sendTransport = options.send ?? (async () => false);
    this.onStatus = options.onStatus ?? (() => undefined);
    this.replayWindow = new ReplayWindow();
    this.connected = false;
    this.lastHeartbeatAt = null;
    this.lastHelloAt = null;
    this.phone = sanitizeTelemetry({});
    this.phoneAppState = "active";
    this.phoneDevice = { model: null, device: null, androidSdk: null, phoneNodeId: null };
    this.lastVerifiedWorkload = null;
    this.outstanding = new Map();
    this.fencingSeq = 0;
    this.paused = options.paused ?? false;
    this.draining = options.draining ?? false;
    this.stopped = false;
    this.authFailures = 0;
    this.lastError = null;
    this.hostGuard = evaluateHostGuard({});
    this.timings = new Map();
    this.tickInFlight = null;
    this.stats = {
      offered: 0,
      accepted: 0,
      completed: 0,
      failed: 0,
      retried: 0,
      cancelled: 0,
      staleResultsIgnored: 0,
      duplicatesIgnored: 0,
      duplicateEnqueues: 0,
      authFailures: 0,
      throttlePaused: 0,
    };
  }

  setHostGuard(guard) {
    this.hostGuard = evaluateHostGuard(guard ?? {});
    return this.hostGuard;
  }

  noteTiming(taskId, phase, at) {
    if (!taskId) return;
    let entry = this.timings.get(taskId);
    if (!entry) {
      entry = { createdAt: null };
      this.timings.set(taskId, entry);
    }
    if (phase === "createdAt" && entry.createdAt === null) entry.createdAt = at;
    else if (entry[phase] === undefined || entry[phase] === null) entry[phase] = at;
    while (this.timings.size > 500) {
      const oldest = this.timings.keys().next().value;
      if (oldest === undefined) break;
      this.timings.delete(oldest);
    }
  }

  timingFor(task) {
    const entry = this.timings.get(task.id);
    const createdAt = entry?.createdAt ?? task.created_at;
    const offeredAt = entry?.offeredAt ?? null;
    const acceptedAt = entry?.acceptedAt ?? null;
    const firstProgressAt = entry?.firstProgressAt ?? null;
    const resultAt = entry?.resultAt ?? null;
    const errorAt = entry?.errorAt ?? null;
    const terminalAt = resultAt ?? errorAt;
    return {
      createdAt,
      offeredAt,
      acceptedAt,
      firstProgressAt,
      resultAt,
      errorAt,
      queueDelayMs: offeredAt !== null ? Math.max(0, offeredAt - createdAt) : null,
      offerToAcceptMs:
        offeredAt !== null && acceptedAt !== null ? Math.max(0, acceptedAt - offeredAt) : null,
      acceptToResultMs:
        acceptedAt !== null && terminalAt !== null
          ? Math.max(0, terminalAt - acceptedAt)
          : null,
      offerToResultMs:
        offeredAt !== null && terminalAt !== null ? Math.max(0, terminalAt - offeredAt) : null,
      totalMs:
        terminalAt !== null ? Math.max(0, terminalAt - createdAt) : null,
    };
  }

  timingSummary() {
    // Computed strictly from the bounded in-memory timing map. Never query
    // the task store here: this runs on every status write/health request and
    // synchronous per-task SQLite reads would stall the event loop.
    const completed = [];
    for (const entry of this.timings.values()) {
      if (entry.resultAt !== null && entry.resultAt !== undefined && entry.createdAt !== null) {
        completed.push(entry);
      }
    }
    const collect = (derive) => {
      const values = [];
      for (const entry of completed) {
        const value = derive(entry);
        if (typeof value === "number" && Number.isFinite(value)) values.push(value);
      }
      if (values.length === 0) return null;
      values.sort((a, b) => a - b);
      const quantile = (q) =>
        Math.round(values[Math.min(values.length - 1, Math.max(0, Math.floor(q * (values.length - 1))))]);
      return {
        n: values.length,
        p50: quantile(0.5),
        p95: quantile(0.95),
        max: Math.round(values[values.length - 1]),
      };
    };
    return {
      tracked: this.timings.size,
      queueDelayMs: collect((e) =>
        e.offeredAt !== null && e.offeredAt !== undefined ? e.offeredAt - e.createdAt : null,
      ),
      offerToAcceptMs: collect((e) =>
        e.acceptedAt !== null && e.acceptedAt !== undefined && e.offeredAt !== null && e.offeredAt !== undefined
          ? e.acceptedAt - e.offeredAt
          : null,
      ),
      acceptToResultMs: collect((e) =>
        e.acceptedAt !== null && e.acceptedAt !== undefined ? e.resultAt - e.acceptedAt : null,
      ),
      offerToResultMs: collect((e) =>
        e.offeredAt !== null && e.offeredAt !== undefined ? e.resultAt - e.offeredAt : null,
      ),
      totalMs: collect((e) => e.resultAt - e.createdAt),
    };
  }

  async recover() {
    const now = this.now();
    const tasks = this.store.nonTerminal();
    for (const task of tasks) {
      if (task.status === "offered" || task.status === "executing") {
        if (task.attempts < task.max_attempts) {
          this.store.update(task.id, {
            status: "queued",
            lease_until: null,
            fencing_token: null,
            available_at: now + 250,
            error: "recovered_after_restart",
            updated_at: now,
          });
          this.stats.retried += 1;
        } else {
          this.store.update(task.id, {
            status: "failed",
            lease_until: null,
            fencing_token: null,
            error: "lease_lost_after_restart",
            updated_at: now,
          });
          this.stats.failed += 1;
        }
      }
    }
    this.outstanding.clear();
  }

  setSend(fn) {
    this.sendTransport = fn;
  }

  async send(type, payload) {
    const envelope = createEnvelope({
      type,
      nodeId: this.nodeId,
      payload,
      secret: this.secret,
      now: this.now(),
    });
    try {
      await this.sendTransport(envelope);
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message.slice(0, 120) : "send_failed";
      return false;
    }
  }

  async onConnected() {
    this.connected = false;
    this.lastHeartbeatAt = null;
    this.phoneDevice = { model: null, device: null, androidSdk: null, phoneNodeId: null };
    await this.send("hello", {
      protocolVersion: PROTOCOL_VERSION,
      daemonVersion: DAEMON_VERSION,
      nodeId: this.nodeId,
      phoneNodeId: this.phoneNodeId,
      workloads: WORKLOADS,
      maxWorkers: this.limits.maxWorkers,
      memoryBudgetMiB: this.limits.memoryBudgetMiB,
    });
  }

  async onDisconnected(now = this.now()) {
    this.connected = false;
    this.lastError = "transport_disconnected";
    for (const [taskId, lease] of this.outstanding) {
      const task = this.store.get(taskId);
      if (!task) continue;
      if (task.attempts < task.max_attempts) {
        this.store.update(taskId, {
          status: "queued",
          lease_until: null,
          fencing_token: null,
          available_at: now + Math.min(10_000, 500 * 2 ** Math.max(0, task.attempts - 1)),
          error: "transport_disconnected",
          updated_at: now,
        });
        this.stats.retried += 1;
      } else {
        this.store.update(taskId, {
          status: "failed",
          lease_until: null,
          fencing_token: null,
          error: "transport_disconnected_after_retries",
          updated_at: now,
        });
        this.stats.failed += 1;
      }
      void lease;
    }
    this.outstanding.clear();
  }

  enqueue(input) {
    if (this.stopped) return { ok: false, error: "daemon_stopped" };
    const validation = validateWorkloadPayload(input.workload, input.payload ?? {});
    if (!validation.ok) return validation;
    if (this.store.counts().queued >= this.limits.maxQueue) {
      return { ok: false, error: "queue_full" };
    }
    const now = this.now();
    const { task, duplicate } = this.store.enqueue({
      ...input,
      maxAttempts: input.maxAttempts ?? this.limits.maxAttempts,
      now,
    });
    if (!duplicate) this.noteTiming(task.id, "createdAt", task.created_at);
    this.stats.duplicateEnqueues += duplicate ? 1 : 0;
    return { ok: true, task: this.publicTask(task), duplicate };
  }

  publicTask(task) {
    if (!task) return null;
    return {
      id: task.id,
      workload: task.workload,
      status: task.status,
      attempts: task.attempts,
      maxAttempts: task.max_attempts,
      deadlineAt: task.deadline_at,
      availableAt: task.available_at,
      leaseUntil: task.lease_until,
      fencingToken: task.fencing_token,
      error: task.error,
      result: this.store.readResult(task),
      createdAt: task.created_at,
      updatedAt: task.updated_at,
      completedAt: task.status === "completed" ? task.updated_at : null,
      timing: this.timingFor(task),
    };
  }

  getTask(id) {
    return this.publicTask(this.store.get(id));
  }

  /**
   * Bounded batch lookup used by soak/reporting tools. Callers pass at most
   * 200 unique ids per request; missing rows are reported separately so
   * retention pruning is visible instead of appearing as an error.
   */
  getTasks(ids) {
    const tasks = [];
    const missing = [];
    const seen = new Set();
    for (const id of ids) {
      if (typeof id !== "string" || !/^[A-Za-z0-9-]{4,80}$/.test(id)) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      const task = this.getTask(id);
      if (task) tasks.push(task);
      else missing.push(id);
    }
    return { tasks, missing };
  }

  computeThrottle(now) {
    if (!this.hostGuard.ok) return { workers: 0, reason: `host_guard:${this.hostGuard.reason}` };
    if (!this.connected || this.lastHeartbeatAt === null) return { workers: 0, reason: "phone_unavailable" };
    if (now - this.lastHeartbeatAt > this.limits.heartbeatStaleMs) {
      return { workers: 0, reason: "heartbeat_stale" };
    }
    const t = this.phone;
    if (this.phoneAppState === "paused" || this.phoneAppState === "stopped") {
      return { workers: 0, reason: `phone_${this.phoneAppState}` };
    }
    if (t.thermalStatus !== null && t.thermalStatus >= this.limits.thermalSevereStatus) {
      return { workers: 0, reason: "thermal_severe" };
    }
    if (t.batteryTempC !== null && t.batteryTempC >= this.limits.thermalHardC) {
      return { workers: 0, reason: "battery_thermal_hard" };
    }
    if (t.availableMemMiB !== null && t.availableMemMiB < this.limits.memoryHardMiB) {
      return { workers: 0, reason: "memory_hard" };
    }
    if (t.freeStorageMiB !== null && t.freeStorageMiB < this.limits.storageHardMiB) {
      return { workers: 0, reason: "storage_hard" };
    }
    if (this.phoneAppState === "paused_thermal") return { workers: 0, reason: "phone_thermal_pause" };
    if (this.phoneAppState === "paused_memory") return { workers: 0, reason: "phone_memory_pause" };
    if (this.phoneAppState === "paused_storage") return { workers: 0, reason: "phone_storage_pause" };
    let workers = clamp(this.limits.maxWorkers, 1, 4, 2);
    if (t.batteryTempC !== null && t.batteryTempC >= this.limits.thermalSoftC) {
      workers = Math.min(workers, this.limits.minWorkers);
    }
    if (t.availableMemMiB !== null && t.availableMemMiB < this.limits.memorySoftMiB) {
      workers = Math.min(workers, this.limits.minWorkers);
    }
    if (t.freeStorageMiB !== null && t.freeStorageMiB < this.limits.storageSoftMiB) {
      workers = Math.min(workers, this.limits.minWorkers);
    }
    if (t.rttMs !== null && t.rttMs > this.limits.rttSoftMs) {
      workers = Math.min(workers, this.limits.minWorkers);
    }
    return { workers, reason: null };
  }

  async tick(now = this.now()) {
    // Serialize ticks: an immediate post-enqueue/completion tick must never
    // run concurrently with the periodic tick and double-offer a queued task.
    if (this.tickInFlight) return this.tickInFlight;
    this.tickInFlight = this.runTick(now).finally(() => {
      this.tickInFlight = null;
    });
    return this.tickInFlight;
  }

  async runTick(now = this.now()) {
    if (this.stopped) return;
    // Expire deadlines and leases.
    for (const task of this.store.nonTerminal()) {
      if (task.deadline_at < now) {
        await this.failTask(task, "deadline_exceeded", now, true);
        continue;
      }
      if (
        (task.status === "offered" || task.status === "executing") &&
        task.lease_until !== null &&
        task.lease_until < now
      ) {
        const lease = this.outstanding.get(task.id);
        if (task.attempts < task.max_attempts) {
          this.store.update(task.id, {
            status: "queued",
            lease_until: null,
            fencing_token: null,
            available_at: now + Math.min(10_000, 500 * 2 ** Math.max(0, task.attempts - 1)),
            error: "lease_expired",
            updated_at: now,
          });
          this.stats.retried += 1;
        } else {
          this.store.update(task.id, {
            status: "failed",
            lease_until: null,
            fencing_token: null,
            error: "lease_expired_after_retries",
            updated_at: now,
          });
          this.stats.failed += 1;
        }
        this.outstanding.delete(task.id);
        void lease;
      }
    }

    const throttle = this.computeThrottle(now);
    if (throttle.reason) this.stats.throttlePaused += 0;
    if (this.paused || this.draining || this.stopped || throttle.workers === 0) {
      this.onStatus(this.status(now));
      return;
    }
    const capacity = throttle.workers - this.outstanding.size;
    if (capacity <= 0) {
      this.onStatus(this.status(now));
      return;
    }
    const queued = this.store.queuedReady(now, capacity);
    for (const task of queued) {
      const attempt = task.attempts + 1;
      const fencingToken = `${this.nodeId}:${++this.fencingSeq}:${attempt}`;
      const leaseUntil = now + this.limits.leaseMs;
      let offerPayload;
      try {
        offerPayload = this.store.readPayload(task);
      } catch (error) {
        this.store.update(task.id, {
          status: "failed",
          error: error instanceof Error ? error.message.slice(0, 120) : "payload_unavailable",
          updated_at: now,
        });
        this.stats.failed += 1;
        continue;
      }
      const offer = {
        taskId: task.id,
        workload: task.workload,
        payload: offerPayload,
        deadlineAt: task.deadline_at,
        leaseUntil,
        attempt,
        fencingToken,
        memoryBudgetMiB: this.limits.memoryBudgetMiB,
        idempotencyKey: task.idempotency_key ?? task.id,
      };
      const valid = validateTaskOffer(offer);
      if (!valid.ok) {
        this.store.update(task.id, {
          status: "failed",
          error: `offer_invalid:${valid.error}`,
          updated_at: now,
        });
        this.stats.failed += 1;
        continue;
      }
      // CAS-like claim only when still queued and available.
      const current = this.store.get(task.id);
      if (!current || current.status !== "queued" || current.available_at > now) continue;
      this.store.update(task.id, {
        status: "offered",
        attempts: attempt,
        lease_until: leaseUntil,
        fencing_token: fencingToken,
        error: null,
        updated_at: now,
      });
      this.outstanding.set(task.id, {
        fencingToken,
        attempt,
        leaseUntil,
        offeredAt: now,
      });
      this.noteTiming(task.id, "createdAt", task.created_at);
      this.noteTiming(task.id, "offeredAt", now);
      this.stats.offered += 1;
      const sent = await this.send("task_offer", offer);
      if (!sent) {
        this.store.update(task.id, {
          status: "queued",
          lease_until: null,
          fencing_token: null,
          available_at: now + 500,
          error: "offer_send_failed",
          updated_at: now,
        });
        this.outstanding.delete(task.id);
      }
    }
    this.onStatus(this.status(now));
  }

  async failTask(task, reason, now, sendCancel = false) {
    this.store.update(task.id, {
      status: "failed",
      lease_until: null,
      fencing_token: null,
      error: reason,
      updated_at: now,
    });
    const lease = this.outstanding.get(task.id);
    this.outstanding.delete(task.id);
    if (sendCancel && lease && this.connected) {
      await this.send("task_cancel", {
        taskId: task.id,
        fencingToken: lease.fencingToken,
        reason,
      });
    }
    this.stats.failed += 1;
  }

  async cancelTask(taskId, reason = "operator_cancelled", now = this.now()) {
    const task = this.store.get(taskId);
    if (!task) return { ok: false, error: "not_found" };
    if (["completed", "failed", "cancelled"].includes(task.status)) {
      return { ok: true, task: this.publicTask(task) };
    }
    const lease = this.outstanding.get(taskId);
    this.store.update(taskId, {
      status: "cancelled",
      lease_until: null,
      fencing_token: null,
      error: reason,
      updated_at: now,
    });
    this.outstanding.delete(taskId);
    this.stats.cancelled += 1;
    if (lease && this.connected) {
      await this.send("task_cancel", {
        taskId,
        fencingToken: lease.fencingToken,
        reason,
      });
    }
    return { ok: true, task: this.getTask(taskId) };
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    this.store.setMeta("paused", this.paused ? "1" : "0");
    return this.paused;
  }

  setDraining(draining) {
    this.draining = Boolean(draining);
    this.store.setMeta("draining", this.draining ? "1" : "0");
    return this.draining;
  }

  async handleEnvelope(envelope, options = {}) {
    const now = options.now ?? this.now();
    const verified = verifyEnvelope(envelope, this.secret, {
      now,
      replayWindow: this.replayWindow,
    });
    if (!verified.ok) {
      this.stats.authFailures += 1;
      this.authFailures += 1;
      this.lastError = `auth:${verified.reason}`;
      return { ok: false, reason: verified.reason, closeTransport: true };
    }
    if (envelope.nodeId !== this.phoneNodeId) {
      this.stats.authFailures += 1;
      return { ok: false, reason: "wrong_node", closeTransport: true };
    }
    const payload = verified.payload ?? {};
    switch (envelope.type) {
      case "hello_ack": {
        if (payload.phoneNodeId && payload.phoneNodeId !== this.phoneNodeId) {
          this.stats.authFailures += 1;
          return { ok: false, reason: "wrong_phone_identity", closeTransport: true };
        }
        this.connected = true;
        this.lastHelloAt = now;
        this.lastHeartbeatAt = now;
        this.phoneDevice = {
          model:
            typeof payload.model === "string" && payload.model.trim()
              ? payload.model.trim().slice(0, 64)
              : null,
          device:
            typeof payload.device === "string" && payload.device.trim()
              ? payload.device.trim().slice(0, 64)
              : null,
          androidSdk:
            typeof payload.androidSdk === "number" && Number.isFinite(payload.androidSdk)
              ? payload.androidSdk
              : null,
          phoneNodeId:
            typeof payload.phoneNodeId === "string" ? payload.phoneNodeId.slice(0, 64) : null,
        };
        this.phone = sanitizeTelemetry(payload.telemetry);
        this.phoneAppState = this.phone.appState;
        break;
      }
      case "heartbeat": {
        this.connected = true;
        this.lastHeartbeatAt = now;
        this.phone = sanitizeTelemetry(payload.telemetry);
        this.phoneAppState = this.phone.appState;
        if (typeof payload.rttMs === "number") this.phone.rttMs = clamp(payload.rttMs, 0, 60_000, null);
        break;
      }
      case "pong":
      case "ack": {
        this.lastHeartbeatAt = now;
        break;
      }
      case "task_accept": {
        const lease = this.outstanding.get(payload.taskId);
        const task = this.store.get(payload.taskId);
        if (!lease || !task || lease.fencingToken !== payload.fencingToken) {
          this.stats.staleResultsIgnored += 1;
          break;
        }
        if (task.status === "offered") {
          this.store.update(task.id, { status: "executing", updated_at: now });
          this.noteTiming(task.id, "acceptedAt", now);
          this.stats.accepted += 1;
        }
        break;
      }
      case "task_progress": {
        const lease = this.outstanding.get(payload.taskId);
        if (lease && lease.fencingToken === payload.fencingToken) {
          lease.leaseUntil = now + Math.min(this.limits.leaseMs, 30_000);
          this.store.update(payload.taskId, { lease_until: lease.leaseUntil, updated_at: now });
          this.noteTiming(payload.taskId, "firstProgressAt", now);
        }
        break;
      }
      case "task_result": {
        const lease = this.outstanding.get(payload.taskId);
        const task = this.store.get(payload.taskId);
        if (!task) {
          this.stats.staleResultsIgnored += 1;
          break;
        }
        if (task.status === "completed") {
          this.stats.duplicatesIgnored += 1;
          break;
        }
        if (!lease || lease.fencingToken !== payload.fencingToken || task.status === "cancelled") {
          this.stats.staleResultsIgnored += 1;
          break;
        }
        const resultObj = payload.result ?? {};
        const resultJson = JSON.stringify(resultObj);
        if (Buffer.byteLength(resultJson, "utf8") > this.limits.maxResultBytes) {
          await this.failTask(task, "result_too_large", now);
          break;
        }
        if (
          resultObj &&
          typeof resultObj === "object" &&
          resultObj.ok === true &&
          ADMISSION_WORKLOADS.includes(task.workload)
        ) {
          this.lastVerifiedWorkload = {
            taskId: task.id,
            workload: task.workload,
            completedAt: now,
          };
        }
        this.store.update(task.id, {
          status: "completed",
          result_json: this.store.encodeStoredResult(task.workload, resultObj),
          error: null,
          lease_until: null,
          updated_at: now,
        });
        this.outstanding.delete(task.id);
        this.noteTiming(task.id, "resultAt", now);
        this.stats.completed += 1;
        break;
      }
      case "task_error": {
        const lease = this.outstanding.get(payload.taskId);
        const task = this.store.get(payload.taskId);
        if (!task || !lease || lease.fencingToken !== payload.fencingToken) {
          this.stats.staleResultsIgnored += 1;
          break;
        }
        const message = String(payload.error ?? "executor_error").slice(0, 200);
        this.noteTiming(task.id, "errorAt", now);
        if (task.attempts < task.max_attempts) {
          this.store.update(task.id, {
            status: "queued",
            lease_until: null,
            fencing_token: null,
            available_at: now + Math.min(10_000, 500 * 2 ** Math.max(0, task.attempts - 1)),
            error: message,
            updated_at: now,
          });
          this.stats.retried += 1;
        } else {
          this.store.update(task.id, {
            status: "failed",
            lease_until: null,
            fencing_token: null,
            error: message,
            updated_at: now,
          });
          this.stats.failed += 1;
        }
        this.outstanding.delete(task.id);
        break;
      }
      case "error": {
        this.lastError = String(payload.error ?? "phone_error").slice(0, 160);
        break;
      }
      default:
        break;
    }
    return { ok: true, type: envelope.type, closeTransport: false };
  }

  admission(now = this.now()) {
    return evaluateComputeAdmission({
      connected: this.connected,
      lastHeartbeatAt: this.lastHeartbeatAt,
      now,
      device: this.phoneDevice,
      telemetry: this.phone,
      lastVerifiedWorkload: this.lastVerifiedWorkload,
    });
  }

  status(now = this.now(), overrideThrottle = null) {
    const throttle = overrideThrottle ?? this.computeThrottle(now);
    return {
      capturedAt: new Date(now).toISOString(),
      nodeId: this.nodeId,
      phoneNodeId: this.phoneNodeId,
      daemonVersion: DAEMON_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      connected: this.connected,
      lastHeartbeatAt: this.lastHeartbeatAt ? new Date(this.lastHeartbeatAt).toISOString() : null,
      lastHeartbeatAgoMs: this.lastHeartbeatAt === null ? null : Math.max(0, now - this.lastHeartbeatAt),
      phoneTelemetry: this.phone,
      phoneDevice: this.phoneDevice,
      lastVerifiedWorkload: this.lastVerifiedWorkload,
      admission: this.admission(now),
      phoneAppState: this.phoneAppState,
      queue: this.store.counts(),
      outstanding: this.outstanding.size,
      effectiveWorkers: throttle.workers,
      throttleReason: throttle.reason,
      paused: this.paused,
      draining: this.draining,
      queuedReady: this.store.queuedReady(now, this.limits.maxQueue).length,
      stats: { ...this.stats },
      authFailures: this.authFailures,
      limits: {
        maxWorkers: this.limits.maxWorkers,
        memoryBudgetMiB: this.limits.memoryBudgetMiB,
        recoveryStorageMiB: this.limits.recoveryStorageMiB,
        leaseMs: this.limits.leaseMs,
      },
      lastError: this.lastError,
      hostGuard: this.hostGuard,
      timings: this.timingSummary(),
      transport: "persistent authenticated TCP (primary) / adb forward (dev)",
    };
  }
}
