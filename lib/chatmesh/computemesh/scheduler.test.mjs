import { describe, expect, it, beforeEach } from "vitest";
import {
  ComputeMeshScheduler,
  TaskStore,
  evaluateHostGuard,
} from "../../../services/nova/computemesh-core.mjs";
import { createEnvelope } from "./protocol.mjs";

const SECRET = "test-pairing-token-0123456789abcdef";
const PHONE = "poco-m6-5g-01";

function makeScheduler(nowRef, sendRef) {
  const dir = ":memory:";
  const store = new TaskStore(dir, SECRET);
  const scheduler = new ComputeMeshScheduler({
    store,
    secret: SECRET,
    phoneNodeId: PHONE,
    limits: { maxWorkers: 2 },
    now: () => nowRef.value,
    send: async (env) => {
      sendRef.push(env);
    },
  });
  return { dir, store, scheduler };
}

function phoneMessage(type, payload, now) {
  return createEnvelope({ type, nodeId: PHONE, payload, secret: SECRET, now });
}

const healthyTelemetry = {
  batteryTempC: 31,
  thermalStatus: 0,
  availableMemMiB: 1800,
  freeStorageMiB: 30000,
  rttMs: 4,
  appState: "active",
};

describe("ComputeMesh scheduler and failure handling", () => {
  const openStores = [];
  beforeEach(() => {
    for (const store of openStores.splice(0)) {
      try {
        store.close();
      } catch {
        // already closed
      }
    }
  });

  function setup() {
    const nowRef = { value: 1_700_000_000_000 };
    const sent = [];
    const s = makeScheduler(nowRef, sent);
    openStores.push(s.store);
    return { ...s, nowRef, sent };
  }

  it("offers, accepts, completes and returns deduplicated idempotent enqueue", async () => {
    const { scheduler, store, nowRef, sent } = setup();
    await scheduler.onConnected();
    await scheduler.handleEnvelope(
      phoneMessage("hello_ack", { telemetry: healthyTelemetry }, nowRef.value),
      { now: nowRef.value },
    );
    const enq = scheduler.enqueue({
      workload: "backup-checksum",
      payload: { dataBase64: "aGVsbG8=" },
      idempotencyKey: "k1",
      deadlineAt: nowRef.value + 60_000,
    });
    expect(enq.ok).toBe(true);
    const dup = scheduler.enqueue({
      workload: "backup-checksum",
      payload: { dataBase64: "aGVsbG8=" },
      idempotencyKey: "k1",
      deadlineAt: nowRef.value + 60_000,
    });
    expect(dup.duplicate).toBe(true);
    await scheduler.tick(nowRef.value);
    const offer = sent.find((env) => env.type === "task_offer");
    expect(offer).toBeTruthy();
    const offerPayload = (await import("./protocol.mjs")).verifyEnvelope(offer, SECRET, { now: nowRef.value });
    expect(offerPayload.ok).toBe(true);
    const taskId = offerPayload.payload.taskId;
    const token = offerPayload.payload.fencingToken;
    await scheduler.handleEnvelope(
      phoneMessage("task_accept", { taskId, fencingToken: token }, nowRef.value),
      { now: nowRef.value },
    );
    await scheduler.handleEnvelope(
      phoneMessage("task_result", { taskId, fencingToken: token, result: { ok: true, sha256: "abc" } }, nowRef.value),
      { now: nowRef.value },
    );
    expect(scheduler.getTask(taskId).status).toBe("completed");
    expect(scheduler.getTask(taskId).result.sha256).toBe("abc");
    // Duplicate result is ignored, not counted twice.
    await scheduler.handleEnvelope(
      phoneMessage("task_result", { taskId, fencingToken: token, result: { ok: true } }, nowRef.value),
      { now: nowRef.value },
    );
    expect(scheduler.stats.completed).toBe(1);
    expect(scheduler.stats.duplicatesIgnored).toBe(1);
    store.close();
  });

  it("handles executor crash/lease expiry, stale fencing results, duplicate execution and retry backoff", async () => {
    const { scheduler, nowRef, sent } = setup();
    await scheduler.onConnected();
    await scheduler.handleEnvelope(
      phoneMessage("hello_ack", { telemetry: healthyTelemetry }, nowRef.value),
      { now: nowRef.value },
    );
    scheduler.enqueue({ workload: "realtime-hint", payload: { hint: { kind: "sync", seq: 1 } }, deadlineAt: nowRef.value + 120_000 });
    await scheduler.tick(nowRef.value);
    const firstOffer = sent.filter((e) => e.type === "task_offer").pop();
    const first = (await import("./protocol.mjs")).verifyEnvelope(firstOffer, SECRET, { now: nowRef.value }).payload;
    // Executor crashes mid-job: no result; lease expires (phone keeps heartbeating).
    nowRef.value += 16_000;
    await scheduler.handleEnvelope(
      phoneMessage("heartbeat", { telemetry: healthyTelemetry }, nowRef.value),
      { now: nowRef.value },
    );
    await scheduler.tick(nowRef.value);
    expect(scheduler.stats.retried).toBe(1);
    // Retry backoff delays the next offer briefly.
    await scheduler.tick(nowRef.value + 100);
    expect(sent.filter((e) => e.type === "task_offer").length).toBe(1);
    nowRef.value += 600;
    await scheduler.tick(nowRef.value);
    const secondOffer = sent.filter((e) => e.type === "task_offer").pop();
    const second = (await import("./protocol.mjs")).verifyEnvelope(secondOffer, SECRET, { now: nowRef.value }).payload;
    expect(second.attempt).toBe(2);
    expect(second.fencingToken).not.toBe(first.fencingToken);
    // Stale result from first attempt is ignored.
    await scheduler.handleEnvelope(
      phoneMessage("task_result", { taskId: first.taskId, fencingToken: first.fencingToken, result: { ok: true } }, nowRef.value),
      { now: nowRef.value },
    );
    expect(scheduler.stats.staleResultsIgnored).toBe(1);
    await scheduler.handleEnvelope(
      phoneMessage("task_accept", { taskId: second.taskId, fencingToken: second.fencingToken }, nowRef.value),
      { now: nowRef.value },
    );
    expect(scheduler.getTask(first.taskId).status).toBe("executing");
    // Duplicate execution attempt with current token completes once.
    await scheduler.handleEnvelope(
      phoneMessage("task_result", { taskId: second.taskId, fencingToken: second.fencingToken, result: { ok: true } }, nowRef.value),
      { now: nowRef.value },
    );
    await scheduler.handleEnvelope(
      phoneMessage("task_result", { taskId: second.taskId, fencingToken: second.fencingToken, result: { ok: true } }, nowRef.value),
      { now: nowRef.value },
    );
    expect(scheduler.stats.completed).toBe(1);
  });

  it("throttles/pauses on thermal, memory and storage pressure and drains safely", async () => {
    const { scheduler, nowRef, sent } = setup();
    await scheduler.onConnected();
    await scheduler.handleEnvelope(
      phoneMessage("hello_ack", { telemetry: { ...healthyTelemetry, batteryTempC: 44 } }, nowRef.value),
      { now: nowRef.value },
    );
    scheduler.enqueue({ workload: "provider-health", payload: { samples: [] }, deadlineAt: nowRef.value + 120_000 });
    await scheduler.tick(nowRef.value);
    expect(sent.filter((e) => e.type === "task_offer").length).toBe(0);
    expect(scheduler.status(nowRef.value).throttleReason).toBe("battery_thermal_hard");
    await scheduler.handleEnvelope(
      phoneMessage("heartbeat", { telemetry: { ...healthyTelemetry, availableMemMiB: 150 } }, nowRef.value),
      { now: nowRef.value },
    );
    expect(scheduler.status(nowRef.value).throttleReason).toBe("memory_hard");
    await scheduler.handleEnvelope(
      phoneMessage("heartbeat", { telemetry: { ...healthyTelemetry, freeStorageMiB: 100 } }, nowRef.value),
      { now: nowRef.value },
    );
    expect(scheduler.status(nowRef.value).throttleReason).toBe("storage_hard");
    await scheduler.handleEnvelope(
      phoneMessage("heartbeat", { telemetry: { ...healthyTelemetry, batteryTempC: 39 } }, nowRef.value),
      { now: nowRef.value },
    );
    expect(scheduler.status(nowRef.value).effectiveWorkers).toBe(1);
    scheduler.setDraining(true);
    await scheduler.tick(nowRef.value);
    expect(sent.filter((e) => e.type === "task_offer").length).toBe(0);
    scheduler.setDraining(false);
    await scheduler.tick(nowRef.value);
    expect(sent.filter((e) => e.type === "task_offer").length).toBe(1);
  });

  it("records per-stage task timing and pauses dispatch under NOVA host pressure", async () => {
    const { scheduler, nowRef, sent } = setup();
    await scheduler.onConnected();
    await scheduler.handleEnvelope(
      phoneMessage("hello_ack", { telemetry: healthyTelemetry }, nowRef.value),
      { now: nowRef.value },
    );
    const enq = scheduler.enqueue({
      workload: "quota-math",
      payload: { rows: [] },
      deadlineAt: nowRef.value + 60_000,
    });
    const taskId = enq.task.id;
    await scheduler.tick(nowRef.value);
    const offer = sent.filter((e) => e.type === "task_offer").pop();
    const fencingToken = (await import("./protocol.mjs")).verifyEnvelope(offer, SECRET, {
      now: nowRef.value,
    }).payload.fencingToken;
    nowRef.value += 120;
    await scheduler.handleEnvelope(
      phoneMessage("task_accept", { taskId, fencingToken }, nowRef.value),
      { now: nowRef.value },
    );
    nowRef.value += 480;
    await scheduler.handleEnvelope(
      phoneMessage("task_result", { taskId, fencingToken, result: { ok: true } }, nowRef.value),
      { now: nowRef.value },
    );
    const done = scheduler.getTask(taskId);
    expect(done.completedAt).toBe(nowRef.value);
    expect(done.timing.queueDelayMs).toBe(0);
    expect(done.timing.offerToAcceptMs).toBe(120);
    expect(done.timing.acceptToResultMs).toBe(480);
    expect(done.timing.totalMs).toBe(600);
    const summary = scheduler.status(nowRef.value).timings;
    expect(summary.totalMs).toMatchObject({ n: 1, p50: 600, p95: 600, max: 600 });

    const guard = evaluateHostGuard({ availableMemMiB: 120, memoryPsi10: 5 });
    expect(guard.ok).toBe(false);
    expect(guard.reason).toBe("host_memory_low");
    expect(evaluateHostGuard({ availableMemMiB: 1200, memoryPsi10: 25 }).reason).toBe(
      "host_memory_psi_high",
    );
    expect(evaluateHostGuard({ availableMemMiB: 1200, memoryPsi10: 5 }).ok).toBe(true);
    scheduler.setHostGuard({ availableMemMiB: 150, memoryPsi10: 0, minAvailableMemMiB: 300 });
    const second = scheduler.enqueue({
      workload: "quota-math",
      payload: { rows: [] },
      deadlineAt: nowRef.value + 60_000,
    });
    const offersBefore = sent.filter((e) => e.type === "task_offer").length;
    await scheduler.tick(nowRef.value);
    expect(sent.filter((e) => e.type === "task_offer").length).toBe(offersBefore);
    expect(scheduler.status(nowRef.value).throttleReason).toBe("host_guard:host_memory_low");
    expect(scheduler.getTask(second.task.id).status).toBe("queued");
    scheduler.setHostGuard({ availableMemMiB: 1500, memoryPsi10: 1, minAvailableMemMiB: 300 });
    await scheduler.tick(nowRef.value);
    expect(scheduler.getTask(second.task.id).status).toBe("offered");
  });

  it("handles disconnects, NOVA unavailable recovery, credential revocation and deadlines", async () => {
    const { scheduler, store, nowRef, sent } = setup();
    scheduler.enqueue({ workload: "quota-math", payload: { rows: [] }, deadlineAt: nowRef.value + 60_000 });
    // Phone/NOVA unavailable: no offers.
    await scheduler.tick(nowRef.value);
    expect(sent.filter((e) => e.type === "task_offer").length).toBe(0);
    expect(scheduler.status(nowRef.value).throttleReason).toBe("phone_unavailable");
    // Reconnect and complete.
    await scheduler.onConnected();
    await scheduler.handleEnvelope(phoneMessage("hello_ack", { telemetry: healthyTelemetry }, nowRef.value), { now: nowRef.value });
    await scheduler.tick(nowRef.value);
    const offer = (await import("./protocol.mjs")).verifyEnvelope(
      sent.filter((e) => e.type === "task_offer").pop(),
      SECRET,
      { now: nowRef.value },
    ).payload;
    // Disconnect while executing: task returns to queue, transport recovers.
    scheduler.store.update(offer.taskId, { status: "executing" });
    await scheduler.onDisconnected(nowRef.value);
    expect(scheduler.getTask(offer.taskId).status).toBe("queued");
    await scheduler.onConnected();
    await scheduler.handleEnvelope(phoneMessage("hello_ack", { telemetry: healthyTelemetry }, nowRef.value), { now: nowRef.value });
    nowRef.value += 600;
    await scheduler.tick(nowRef.value);
    expect(sent.filter((e) => e.type === "task_offer").length).toBe(2);
    // Credential revocation: wrong HMAC fails closed and requests disconnect.
    const bad = createEnvelope({ type: "heartbeat", nodeId: PHONE, payload: { telemetry: healthyTelemetry }, secret: "revoked-token-0123456789abcdef", now: nowRef.value });
    const badResult = await scheduler.handleEnvelope(bad, { now: nowRef.value });
    expect(badResult).toMatchObject({ ok: false, reason: "bad_hmac", closeTransport: true });
    // Restart recovery resets persisted in-flight tasks.
    const restarted = new ComputeMeshScheduler({
      store,
      secret: SECRET,
      phoneNodeId: PHONE,
      now: () => nowRef.value,
      send: async () => undefined,
    });
    await restarted.recover();
    expect(store.nonTerminal().some((t) => t.status === "queued")).toBe(true);
    store.update(restarted.store.nonTerminal()[0].id, { deadline_at: nowRef.value - 1 });
    await restarted.tick(nowRef.value);
    expect(restarted.stats.failed).toBeGreaterThanOrEqual(1);
    store.close();
  });

  it("returns bounded batch task lookups with missing ids reported separately", () => {
    const { scheduler, nowRef } = setup();
    const a = scheduler.enqueue({ workload: "quota-math", payload: { rows: [] }, now: nowRef.value });
    const b = scheduler.enqueue({ workload: "quota-math", payload: { rows: [] }, now: nowRef.value });
    const result = scheduler.getTasks([a.task.id, b.task.id, "missing-id-1234", a.task.id]);
    expect(result.tasks.map((task) => task.id).sort()).toEqual([a.task.id, b.task.id].sort());
    expect(result.missing).toEqual(["missing-id-1234"]);
    expect(scheduler.getTasks(["bad id!"]).missing).toEqual([]);
  });
});
