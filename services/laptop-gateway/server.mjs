#!/usr/bin/env node
/**
 * ChatMesh laptop gateway: native WebSocket realtime transport.
 *
 * Runs on the laptop (Node 20+). The app server publishes content-free hints
 * to POST /publish with the shared node secret; authenticated clients connect
 * to /ws with a short-lived HMAC token that names the exact channels they may
 * subscribe to. The gateway holds no canonical data and no database
 * credentials: if it is offline, clients fall back to other providers or to
 * polling and the canonical log in Postgres is unaffected.
 *
 * Env:
 *   GATEWAY_PORT             (default 8787)
 *   GATEWAY_HOST             (default 127.0.0.1; put a TLS tunnel in front)
 *   CHAT_REALTIME_TOKEN_SECRET  same value as the app server
 *   CHATMESH_LAPTOP_NODE_SECRET same value as the app server (publish auth)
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
const TOKEN_SECRET = process.env.CHAT_REALTIME_TOKEN_SECRET ?? process.env.BETTER_AUTH_SECRET ?? "";
const NODE_SECRET = process.env.CHATMESH_LAPTOP_NODE_SECRET ?? "";
const startedAt = Date.now();
const stats = { publishes: 0, delivered: 0, rejected: 0, authFailures: 0, heartbeats: 0 };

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
  if (typeof token !== "string") return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = createHmac("sha256", TOKEN_SECRET).update(body).digest("hex");
  if (!safeEqual(signature, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload || typeof payload.sub !== "string" || !Array.isArray(payload.ch)) return null;
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) return null;
    if (!payload.ch.every((item) => typeof item === "string")) return null;
    return payload;
  } catch {
    return null;
  }
}

/** @type {Set<{ws: import("ws").WebSocket, userId: string, allowed: Set<string>, subs: Set<string>}>} */
const clients = new Set();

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
      maxConnections: MAX_CONNECTIONS,
      publishes: stats.publishes,
      delivered: stats.delivered,
      rejected: stats.rejected,
      authFailures: stats.authFailures,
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
    stats.publishes += 1;
    let delivered = 0;
    const frame = JSON.stringify({ type: "event", channel, event, payload });
    for (const client of clients) {
      if (client.subs.has(channel) && client.ws.readyState === 1) {
        try {
          client.ws.send(frame);
          delivered += 1;
        } catch {
          // A closing socket is removed on its close event.
        }
      }
    }
    stats.delivered += delivered;
    return json(res, 202, { ok: true, delivered });
  }
  return json(res, 404, { ok: false });
});

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16 * 1024 });

wss.on("connection", (ws) => {
  if (clients.size >= MAX_CONNECTIONS) {
    stats.rejected += 1;
    ws.close(4029, "capacity");
    return;
  }
  /** @type {{ws: import("ws").WebSocket, userId: string, allowed: Set<string>, subs: Set<string>} | null} */
  let client = null;
  const authTimer = setTimeout(() => {
    if (!client) ws.close(4001, "auth timeout");
  }, 5000);

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!client) {
      if (msg.type !== "auth") return;
      const payload = verifyToken(String(msg.token ?? ""));
      if (!payload) {
        stats.authFailures += 1;
        ws.send(JSON.stringify({ type: "auth.error" }));
        ws.close(4003, "unauthorized");
        return;
      }
      clearTimeout(authTimer);
      const allowed = new Set(payload.ch);
      const requested = Array.isArray(msg.channels) ? msg.channels : payload.ch;
      const subs = new Set(requested.filter((item) => typeof item === "string" && allowed.has(item)));
      client = { ws, userId: payload.sub, allowed, subs };
      clients.add(client);
      ws.send(JSON.stringify({ type: "auth.ok", channels: [...subs] }));
      return;
    }
    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }
    if (msg.type === "subscribe") {
      for (const channel of Array.isArray(msg.channels) ? msg.channels : []) {
        if (typeof channel === "string" && client.allowed.has(channel)) client.subs.add(channel);
      }
      ws.send(JSON.stringify({ type: "subscribed", channels: [...client.subs] }));
    }
  });

  ws.on("close", () => {
    clearTimeout(authTimer);
    if (client) clients.delete(client);
  });
  ws.on("error", () => ws.close());
});

const heartbeat = setInterval(() => {
  stats.heartbeats += 1;
  for (const client of clients) {
    if (client.ws.readyState === 1) client.ws.ping();
    else clients.delete(client);
  }
}, 30_000);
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
  console.log(`laptop-gateway listening on ws://${HOST}:${PORT}/ws`);
});
