#!/usr/bin/env node
/**
 * Synthetic WebSocket gateway load test.
 *
 * Env:
 *   GATEWAY_URL       default ws://127.0.0.1:8787/ws
 *   GATEWAY_HTTP      default http://127.0.0.1:8787
 *   CHAT_REALTIME_TOKEN_SECRET, CHATMESH_LAPTOP_NODE_SECRET
 *   LOAD_USERS        default "50,100,250,500"
 *   LOAD_CHANNEL      default chatmesh:loadtest:<timestamp>
 *   LOAD_CONNECT_BATCH default 25
 *   LOAD_PUBLISHES    default 3
 *   LOAD_PUBLISH_GAP_MS default 400
 *   LOAD_RECONNECT    "1" to run a reconnect storm at each level
 *   LOAD_OUT          optional JSON output path
 */
import { createHmac, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import WebSocket from "ws";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "ws://127.0.0.1:8787/ws";
const GATEWAY_HTTP = (process.env.GATEWAY_HTTP ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const TOKEN_SECRET = process.env.CHAT_REALTIME_TOKEN_SECRET ?? "";
const NODE_SECRET = process.env.CHATMESH_LAPTOP_NODE_SECRET ?? "";
const LEVELS = (process.env.LOAD_USERS ?? "50,100,250,500")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);
const CHANNEL = process.env.LOAD_CHANNEL ?? `chatmesh:loadtest:${Date.now()}`;
const CONNECT_BATCH = Math.max(1, Number(process.env.LOAD_CONNECT_BATCH ?? 25) || 25);
const PUBLISHES = Math.max(1, Number(process.env.LOAD_PUBLISHES ?? 3) || 3);
const PUBLISH_GAP_MS = Math.max(50, Number(process.env.LOAD_PUBLISH_GAP_MS ?? 400) || 400);
const RECONNECT = process.env.LOAD_RECONNECT === "1";
const OUT = process.env.LOAD_OUT ?? "";
const AUDIENCE = process.env.GATEWAY_AUDIENCE ?? "laptop-ws-gateway";

if (!TOKEN_SECRET || !NODE_SECRET) {
  console.error("CHAT_REALTIME_TOKEN_SECRET and CHATMESH_LAPTOP_NODE_SECRET are required");
  process.exit(1);
}

function signToken(userId, ttlSeconds = 3600) {
  const payload = {
    sub: userId,
    ch: [CHANNEL],
    aud: AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", TOKEN_SECRET).update(body).digest("hex");
  return `${body}.${sig}`;
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function summary(values) {
  return {
    count: values.length,
    min: percentile(values, 0),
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

async function health() {
  try {
    const res = await fetch(`${GATEWAY_HTTP}/healthz`, { signal: AbortSignal.timeout(3000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function connectOne(userId, index) {
  return new Promise((resolve) => {
    const started = performance.now();
    const ws = new WebSocket(GATEWAY_URL, { perMessageDeflate: false, maxPayload: 16 * 1024 });
    let settled = false;
    const done = (ok, error) => {
      if (settled) return;
      settled = true;
      resolve({ ok, ws, connectMs: performance.now() - started, error, userId, index });
    };
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      done(false, "timeout");
    }, 12_000);
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "auth", token: signToken(userId), channels: [CHANNEL] }));
    });
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === "auth.ok") {
        clearTimeout(timer);
        done(true);
      } else if (msg.type === "auth.error") {
        clearTimeout(timer);
        done(false, "auth.error");
      }
    });
    ws.on("error", (error) => {
      clearTimeout(timer);
      done(false, String(error?.message ?? error));
    });
    ws.on("close", (code) => {
      clearTimeout(timer);
      done(false, `closed:${code}`);
    });
  });
}

async function runLevel(users, runId) {
  const before = await health();
  const started = performance.now();
  const connections = [];
  const connectTimes = [];
  let failedConnects = 0;
  const pending = Array.from({ length: users }, (_, index) => index);
  const workers = Array.from({ length: Math.min(CONNECT_BATCH, users) }, async () => {
    for (;;) {
      const index = pending.shift();
      if (index === undefined) return;
      const userId = `load-${runId}-${index}`;
      const result = await connectOne(userId, index);
      connections[index] = result;
      if (result.ok) connectTimes.push(result.connectMs);
      else failedConnects += 1;
    }
  });
  await Promise.all(workers);
  const connectDoneMs = performance.now() - started;

  const live = connections.filter((item) => item && item.ok);
  const deliveryTimes = [];
  const pendingDelivery = new Map();
  let receivedFrames = 0;

  const onMessage = (item, raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.type !== "event" || msg.event !== "hint") return;
    receivedFrames += 1;
    const id = msg.payload?.id;
    const entry = pendingDelivery.get(id);
    if (!entry) return;
    entry.received.add(item.index);
    if (entry.received.size >= users && !entry.done) {
      entry.done = true;
      deliveryTimes.push(performance.now() - entry.sentAt);
    }
  };
  for (const item of live) item.ws.on("message", (raw) => onMessage(item, raw));

  let publishFailures = 0;
  for (let i = 0; i < PUBLISHES; i += 1) {
    const id = randomUUID();
    const entry = { sentAt: performance.now(), received: new Set(), done: false };
    pendingDelivery.set(id, entry);
    try {
      const res = await fetch(`${GATEWAY_HTTP}/publish`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${NODE_SECRET}`,
        },
        body: JSON.stringify({
          channel: CHANNEL,
          event: "hint",
          payload: { v: 1, kind: "sync", id, at: new Date().toISOString() },
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) publishFailures += 1;
    } catch {
      publishFailures += 1;
    }
    await new Promise((resolve) => setTimeout(resolve, PUBLISH_GAP_MS));
  }
  await new Promise((resolve) => setTimeout(resolve, 150));

  let reconnect = null;
  if (RECONNECT) {
    for (const item of connections) {
      if (item?.ws) {
        try {
          item.ws.terminate();
        } catch {
          // ignore
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    const rStart = performance.now();
    const rResults = [];
    let cursor = 0;
    const rWorkers = Array.from({ length: Math.min(CONNECT_BATCH, users) }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= users) return;
        rResults[index] = await connectOne(`load-${runId}-re-${index}`, index);
      }
    });
    await Promise.all(rWorkers);
    const okCount = rResults.filter((item) => item?.ok).length;
    reconnect = {
      attempted: users,
      connected: okCount,
      failed: users - okCount,
      durationMs: Math.round(performance.now() - rStart),
      connectLatencyMs: summary(rResults.filter((item) => item?.ok).map((item) => item.connectMs)),
    };
    for (const item of rResults) {
      if (item?.ws) {
        try {
          item.ws.terminate();
        } catch {
          // ignore
        }
      }
    }
  } else {
    for (const item of connections) {
      if (item?.ws) {
        try {
          item.ws.terminate();
        } catch {
          // ignore
        }
      }
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  const after = await health();
  return {
    users,
    connected: live.length,
    failedConnects,
    connectDurationMs: Math.round(connectDoneMs),
    connectLatencyMs: summary(connectTimes),
    publishes: PUBLISHES,
    expectedFrames: users * PUBLISHES,
    receivedFrames,
    publishFailures,
    deliveryLatencyMs: summary(deliveryTimes),
    completeDeliveries: deliveryTimes.length,
    reconnect,
    gatewayHealthBefore: before,
    gatewayHealthAfter: after,
  };
}

const runId = `${Date.now().toString(36)}`;
const results = [];
console.log(`load-gateway start: url=${GATEWAY_URL} channel=${CHANNEL} levels=${LEVELS.join(",")}`);
for (const users of LEVELS) {
  const result = await runLevel(users, runId);
  results.push(result);
  console.log(
    `users=${users} connected=${result.connected} connectP95=${result.connectLatencyMs.p95}ms ` +
      `deliveries=${result.completeDeliveries}/${result.publishes} deliveryP95=${result.deliveryLatencyMs.p95}ms ` +
      `rx=${result.receivedFrames}/${result.expectedFrames} rss=${result.gatewayHealthAfter?.memoryRssMiB ?? "?"}MiB` +
      (result.reconnect ? ` reconnect=${result.reconnect.connected}/${result.reconnect.attempted}` : ""),
  );
  await new Promise((resolve) => setTimeout(resolve, 800));
}
const output = {
  generatedAt: new Date().toISOString(),
  gatewayUrl: GATEWAY_URL,
  channel: CHANNEL,
  publishesPerLevel: PUBLISHES,
  results,
};
if (OUT) writeFileSync(OUT, JSON.stringify(output, null, 2));
process.exit(0);
