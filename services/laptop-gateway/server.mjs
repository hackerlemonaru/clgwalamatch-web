#!/usr/bin/env node
/**
 * ChatMesh laptop gateway: native WebSocket realtime transport.
 *
 * Runs on the laptop (Node 20+). The app server publishes content-free hints
 * to POST /publish with the shared node secret; authenticated clients connect
 * to /ws with a short-lived HMAC token that names the exact channels they may
 * subscribe to, the gateway audience and the auth session id. The gateway holds
 * no canonical data and no database credentials.
 *
 * Phase 4 protections:
 *   - token expiry enforced in real time (socket closes when exp passes)
 *   - audience validation (a token for another node is rejected)
 *   - optional online session/revocation validation through the app API
 *   - heartbeat with pong timeout; dead sockets are terminated
 *   - slow-consumer backpressure (bufferedAmount cap) closes the socket
 *   - bounded subscriptions per connection, bounded unauthenticated sockets,
 *     auth timeout and per-address pending cap
 *
 * Env:
 *   GATEWAY_PORT             (default 8787)
 *   GATEWAY_HOST             (default 127.0.0.1; put a TLS tunnel in front)
 *   CHAT_REALTIME_TOKEN_SECRET    same value as the app server
 *   CHATMESH_LAPTOP_NODE_SECRET   same value as the app server (publish auth)
 *   GATEWAY_AUDIENCE              expected token audience (default laptop-ws-gateway)
 *   GATEWAY_VALIDATE_URL          optional app validate endpoint (batched)
 *   GATEWAY_VALIDATE_INTERVAL_MS  default 60000 (batched; max 100 tokens/request)
 *   GATEWAY_NODE_NAME             registry node name sent as x-chatmesh-node
 */
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.GATEWAY_PORT ?? 8787);
const HOST = process.env.GATEWAY_HOST ?? "127.0.0.1";
const MAX_CONNECTIONS = Math.max(
  1,
  Math.min(5000, Number(process.env.GATEWAY_MAX_CONNECTIONS ?? 750) || 750),
);
const MAX_PENDING = Math.max(
  1,
  Math.min(2000, Number(process.env.GATEWAY_MAX_PENDING ?? 250) || 250),
);
const MAX_PENDING_PER_IP = Math.max(
  1,
  Math.min(500, Number(process.env.GATEWAY_MAX_PENDING_PER_IP ?? 20) || 20),
);
const MAX_SUBSCRIPTIONS = Math.max(
  1,
  Math.min(500, Number(process.env.GATEWAY_MAX_SUBSCRIPTIONS ?? 50) || 50),
);
const MAX_BUFFERED_BYTES = Math.max(
  16 * 1024,
  Number(process.env.GATEWAY_MAX_BUFFERED_BYTES ?? 512 * 1024) || 512 * 1024,
);
const HEARTBEAT_MS = Math.max(
  100,
  Number(process.env.GATEWAY_HEARTBEAT_MS ?? 30_000) || 30_000,
);
const PONG_TIMEOUT_MS = Math.max(
  HEARTBEAT_MS * 2,
  Number(process.env.GATEWAY_PONG_TIMEOUT_MS ?? HEARTBEAT_MS * 2.5) ||
    HEARTBEAT_MS * 2.5,
);
const AUTH_TIMEOUT_MS = Math.max(
  500,
  Number(process.env.GATEWAY_AUTH_TIMEOUT_MS ?? 5000) || 5000,
);
const AUDIENCE = process.env.GATEWAY_AUDIENCE ?? "laptop-ws-gateway";
const VALIDATE_URL = (process.env.GATEWAY_VALIDATE_URL ?? "").trim();
const VALIDATE_INTERVAL_MS = Math.max(
  1000,
  Number(process.env.GATEWAY_VALIDATE_INTERVAL_MS ?? 60_000) || 60_000,
);
const NODE_NAME = (process.env.GATEWAY_NODE_NAME ?? AUDIENCE).trim();
const TOKEN_SECRET = process.env.CHAT_REALTIME_TOKEN_SECRET ?? "";
const NODE_SECRET = process.env.CHATMESH_LAPTOP_NODE_SECRET ?? "";
const startedAt = Date.now();
const stats = {
  publishes: 0,
  delivered: 0,
  rejected: 0,
  authFailures: 0,
  heartbeats: 0,
  expiredClosed: 0,
  revokedClosed: 0,
  audienceFailures: 0,
  slowConsumers: 0,
  pongTimeouts: 0,
  backpressureDrops: 0,
  publishDuplicates: 0,
  connectionsAccepted: 0,
  connectionsClosed: 0,
  validateRequests: 0,
  validateTokens: 0,
  validateBatches: 0,
  validateFailures: 0,
};
// Bounded publish dedupe window for gateway restarts/retries (at-least-once
// outbox delivery; provider-supported idempotency).
const PUBLISH_DEDUPE_MAX = 5000;
const PUBLISH_DEDUPE_TTL_MS = 10 * 60_000;
const publishDedupe = new Map();
function seenPublish(key, now = Date.now()) {
  if (!key) return false;
  const existing = publishDedupe.get(key);
  if (existing && existing > now) return true;
  publishDedupe.set(key, now + PUBLISH_DEDUPE_TTL_MS);
  if (publishDedupe.size > PUBLISH_DEDUPE_MAX) {
    for (const [entry, expiry] of publishDedupe) {
      if (expiry <= now) publishDedupe.delete(entry);
    }
    while (publishDedupe.size > PUBLISH_DEDUPE_MAX) {
      const oldest = publishDedupe.keys().next().value;
      if (oldest === undefined) break;
      publishDedupe.delete(oldest);
    }
  }
  return false;
}

if (!TOKEN_SECRET || !NODE_SECRET) {
  console.error("laptop-gateway: CHAT_REALTIME_TOKEN_SECRET and CHATMESH_LAPTOP_NODE_SECRET are required");
  process.exit(1);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function verifyToken(token, nowMs = Date.now()) {
  if (typeof token !== "string") return { payload: null, reason: "malformed" };
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return { payload: null, reason: "malformed" };
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = createHmac("sha256", TOKEN_SECRET).update(body).digest("hex");
  if (!safeEqual(signature, expected)) return { payload: null, reason: "signature" };
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload || typeof payload.sub !== "string" || !Array.isArray(payload.ch)) {
      return { payload: null, reason: "malformed" };
    }
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) {
      return { payload: null, reason: "expired" };
    }
    if (typeof payload.iat === "number" && payload.iat * 1000 > nowMs + 120_000) {
      return { payload: null, reason: "iat" };
    }
    if (!payload.ch.every((item) => typeof item === "string")) {
      return { payload: null, reason: "malformed" };
    }
    if (AUDIENCE && payload.aud !== AUDIENCE) {
      stats.audienceFailures += 1;
      return { payload: null, reason: "audience" };
    }
    return { payload, reason: "ok" };
  } catch {
    return { payload: null, reason: "malformed" };
  }
}

/** @type {Set<object>} */
const clients = new Set();
/** @type {Map<string, number>} */
const pendingByIp = new Map();

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = req.url ?? "";
  if (req.method === "GET" && (url === "/healthz" || url.startsWith("/healthz?"))) {
    const memory = process.memoryUsage();
    return json(res, 200, {
      ok: true,
      connections: clients.size,
      pending: pendingByIp.size,
      maxConnections: MAX_CONNECTIONS,
      audience: AUDIENCE,
      nodeName: NODE_NAME,
      ...stats,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      memoryRssMiB: Math.round(memory.rss / 1048576),
    });
  }
  if (req.method === "POST" && url === "/publish") {
    if (!safeEqual(req.headers.authorization ?? "", `Bearer ${NODE_SECRET}`)) {
      return json(res, 401, { ok: false, code: "UNAUTHORIZED" });
    }
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return json(res, 400, { ok: false, code: "BAD_REQUEST" });
    }
    const { channel, event, payload } = body;
    if (
      typeof channel !== "string" ||
      typeof event !== "string" ||
      channel.length === 0 ||
      channel.length > 200 ||
      event.length === 0 ||
      event.length > 64
    ) {
      return json(res, 400, { ok: false, code: "BAD_REQUEST" });
    }
    const idempotencyKey =
      typeof body.idempotencyKey === "string" && body.idempotencyKey
        ? body.idempotencyKey
        : payload && typeof payload === "object" && typeof payload.idempotencyKey === "string"
          ? payload.idempotencyKey
          : null;
    if (seenPublish(idempotencyKey)) {
      stats.publishDuplicates += 1;
      return json(res, 202, { ok: true, duplicate: true, delivered: 0 });
    }
    stats.publishes += 1;
    let delivered = 0;
    const frame = JSON.stringify({ type: "event", channel, event, payload });
    for (const client of [...clients]) {
      if (!client.subs.has(channel) || client.ws.readyState !== 1) continue;
      // Slow consumer protection: never queue an unbounded outbound buffer.
      if (client.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        stats.backpressureDrops += 1;
        stats.slowConsumers += 1;
        try {
          client.ws.close(4009, "slow consumer");
        } catch {
          // ignore
        }
        clients.delete(client);
        continue;
      }
      try {
        client.ws.send(frame);
        delivered += 1;
      } catch {
        // closing socket removed on close event
      }
    }
    stats.delivered += delivered;
    return json(res, 202, { ok: true, delivered });
  }
  return json(res, 404, { ok: false });
});

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16 * 1024 });

/**
 * B62: one batched validation call covers up to 100 live sockets instead of
 * one request per socket per interval (500 sockets every minute used to make
 * 720,000 requests/day; batching makes it ~7,200/day). On API failure, open
 * sockets remain governed by token expiry and are re-checked on the next tick.
 */
async function validateBatch() {
  if (!VALIDATE_URL) return;
  const live = [...clients].filter((client) => client.ws.readyState === 1);
  if (live.length === 0) return;
  const tokens = [...new Set(live.map((client) => client.token))];
  for (let offset = 0; offset < tokens.length; offset += 100) {
    const chunk = tokens.slice(offset, offset + 100);
    stats.validateRequests += 1;
    stats.validateTokens += chunk.length;
    try {
      const res = await fetch(VALIDATE_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${NODE_SECRET}`,
          "x-chatmesh-node": NODE_NAME,
          "content-type": "application/json",
        },
        body: JSON.stringify({ tokens: chunk, audience: AUDIENCE }),
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        stats.validateFailures += 1;
        continue;
      }
      const body = await res.json().catch(() => null);
      if (!body || body.ok !== true || !Array.isArray(body.results)) {
        stats.validateFailures += 1;
        continue;
      }
      stats.validateBatches += 1;
      const inactive = new Set();
      for (let i = 0; i < chunk.length; i += 1) {
        if (body.results[i] && body.results[i].active === false) inactive.add(chunk[i]);
      }
      if (inactive.size === 0) continue;
      for (const client of live) {
        if (!inactive.has(client.token)) continue;
        stats.revokedClosed += 1;
        try {
          client.ws.close(4003, "session revoked");
        } catch {
          // ignore
        }
        clients.delete(client);
      }
    } catch {
      // Network failure must not drop valid sockets; expiry/retries bound it.
      stats.validateFailures += 1;
    }
  }
}

if (VALIDATE_URL) {
  const validateLoop = setInterval(() => {
    void validateBatch();
  }, VALIDATE_INTERVAL_MS);
  validateLoop.unref?.();
}

wss.on("connection", (ws, req) => {
  const ip = req.socket.remoteAddress ?? "unknown";
  const pending = (pendingByIp.get(ip) ?? 0) + 1;
  pendingByIp.set(ip, pending);
  const totalPending = [...pendingByIp.values()].reduce((sum, n) => sum + n, 0);
  if (
    clients.size + totalPending > MAX_CONNECTIONS + MAX_PENDING ||
    pending > MAX_PENDING_PER_IP
  ) {
    stats.rejected += 1;
    pendingByIp.set(ip, Math.max(0, pending - 1));
    ws.close(4029, "capacity");
    return;
  }

  /** @type {object | null} */
  let client = null;
  let expiryTimer = null;
  let closed = false;
  let pendingHeld = true;

  const releasePending = () => {
    if (!pendingHeld) return;
    pendingHeld = false;
    const count = pendingByIp.get(ip) ?? 0;
    if (count <= 1) pendingByIp.delete(ip);
    else pendingByIp.set(ip, count - 1);
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(authTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    releasePending();
    if (client) {
      clients.delete(client);
      stats.connectionsClosed += 1;
    }
  };

  const authTimer = setTimeout(() => {
    if (!client) {
      stats.rejected += 1;
      ws.close(4001, "auth timeout");
    }
  }, AUTH_TIMEOUT_MS);

  ws.on("pong", () => {
    if (client) client.lastPong = Date.now();
  });

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!client) {
      if (msg.type !== "auth") return;
      const { payload, reason } = verifyToken(String(msg.token ?? ""));
      if (!payload) {
        stats.authFailures += 1;
        ws.send(JSON.stringify({ type: "auth.error", reason }));
        ws.close(4003, "unauthorized");
        return;
      }
      clearTimeout(authTimer);
      // The socket is authenticated now; release the unauthenticated pending
      // slot so the per-IP cap limits only sockets still awaiting auth.
      releasePending();
      const allowed = new Set(payload.ch.slice(0, MAX_SUBSCRIPTIONS * 2));
      const requested = Array.isArray(msg.channels) ? msg.channels : payload.ch;
      const subs = new Set(
        requested
          .filter((item) => typeof item === "string" && allowed.has(item))
          .slice(0, MAX_SUBSCRIPTIONS),
      );
      client = {
        ws,
        userId: payload.sub,
        sessionId: typeof payload.sid === "string" ? payload.sid : null,
        token: String(msg.token),
        requestBytes: Buffer.byteLength(String(msg.token)),
        allowed,
        subs,
        expiresAt: payload.exp * 1000,
        lastPong: Date.now(),
      };
      clients.add(client);
      stats.connectionsAccepted += 1;

      // Enforce token expiry while the socket is open (regression: short-lived
      // authenticated sockets used to stay connected after token expiry).
      const remaining = client.expiresAt - Date.now();
      expiryTimer = setTimeout(() => {
        stats.expiredClosed += 1;
        try {
          ws.close(4008, "token expired");
        } catch {
          // ignore
        }
        clients.delete(client);
      }, Math.max(0, Math.min(remaining, 2_147_000_000)));
      expiryTimer.unref?.();

      // Session/revocation checks are performed by the shared validateBatch()
      // loop, not one request per socket.
      ws.send(JSON.stringify({ type: "auth.ok", channels: [...subs], expiresAt: client.expiresAt }));
      return;
    }
    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }
    if (msg.type === "subscribe") {
      const requested = Array.isArray(msg.channels) ? msg.channels : [];
      let truncated = false;
      for (const channel of requested) {
        if (typeof channel !== "string" || !client.allowed.has(channel)) continue;
        if (client.subs.has(channel)) continue;
        if (client.subs.size >= MAX_SUBSCRIPTIONS) {
          truncated = true;
          break;
        }
        client.subs.add(channel);
      }
      ws.send(JSON.stringify({ type: "subscribed", channels: [...client.subs], truncated }));
    }
  });

  ws.on("close", cleanup);
  ws.on("error", () => ws.close());
});

const heartbeat = setInterval(() => {
  stats.heartbeats += 1;
  const now = Date.now();
  for (const client of [...clients]) {
    if (client.ws.readyState !== 1) {
      clients.delete(client);
      continue;
    }
    if (now >= client.expiresAt) {
      stats.expiredClosed += 1;
      try {
        client.ws.close(4008, "token expired");
      } catch {
        // ignore
      }
      clients.delete(client);
      continue;
    }
    if (now - client.lastPong > PONG_TIMEOUT_MS) {
      stats.pongTimeouts += 1;
      try {
        client.ws.terminate();
      } catch {
        // ignore
      }
      clients.delete(client);
      continue;
    }
    try {
      client.ws.ping();
    } catch {
      // ignore
    }
  }
}, HEARTBEAT_MS);
heartbeat.unref?.();

function shutdown() {
  clearInterval(heartbeat);
  for (const client of clients) {
    try {
      client.ws.close(1001, "shutdown");
    } catch {
      // ignore
    }
  }
  wss.close(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(PORT, HOST, () => {
  console.log(`laptop-gateway listening on ws://${HOST}:${PORT}/ws audience=${AUDIENCE}`);
});
