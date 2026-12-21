import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

process.env.CHAT_REALTIME_TOKEN_SECRET = "gateway-test-token-secret";
process.env.CHATMESH_LAPTOP_NODE_SECRET = "gateway-test-node-secret";

import { WebSocketPublisher } from "@/lib/chatmesh/realtime/adapters";
import { signWsToken } from "@/lib/chatmesh/realtime/token";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("no port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function waitForHealth(port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("gateway did not start");
}

describe("laptop native WebSocket gateway", () => {
  let port = 0;
  let child: ChildProcess | null = null;

  beforeAll(async () => {
    port = await freePort();
    child = spawn(
      process.execPath,
      [path.join(process.cwd(), "services/laptop-gateway/server.mjs")],
      {
        env: {
          ...process.env,
          GATEWAY_PORT: String(port),
          GATEWAY_HOST: "127.0.0.1",
          CHAT_REALTIME_TOKEN_SECRET: "gateway-test-token-secret",
          CHATMESH_LAPTOP_NODE_SECRET: "gateway-test-node-secret",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    await waitForHealth(port);
  });

  afterAll(async () => {
    child?.kill();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  it("authenticates a token, scopes channels and delivers published hints", async () => {
    const allowed = ["chatmesh:conv:aaaa", "chatmesh:user:bbbb"];
    const token = signWsToken({
      userId: "user-1",
      channels: allowed,
      ttlSeconds: 120,
      audience: "laptop-ws-gateway",
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const received: unknown[] = [];

    const authed = new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("auth timeout")), 5000);
      socket.on("open", () => {
        socket.send(
          JSON.stringify({
            type: "auth",
            token,
            // Asking for an extra channel must be ignored (not in token).
            channels: [...allowed, "chatmesh:conv:forbidden"],
          }),
        );
      });
      socket.on("message", (raw) => {
        const message = JSON.parse(String(raw)) as {
          type?: string;
          channels?: string[];
          event?: string;
          payload?: unknown;
        };
        if (message.type === "auth.ok") {
          clearTimeout(timer);
          resolve(message.channels ?? []);
        } else if (message.type === "event") {
          received.push({ event: message.event, payload: message.payload });
        }
      });
      socket.on("error", reject);
    });

    const granted = await authed;
    expect(granted).toEqual(allowed);

    const publisher = new WebSocketPublisher(
      `ws://127.0.0.1:${port}`,
      "gateway-test-node-secret",
    );
    const hint = {
      v: 1,
      kind: "sync",
      conversationId: "c1",
      seq: 7,
      at: new Date().toISOString(),
    };
    await publisher.publish("chatmesh:conv:aaaa", "hint", hint);
    // A channel that is not in the token must never be delivered to this client.
    await publisher.publish("chatmesh:conv:forbidden", "hint", hint);
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ event: "hint", payload: hint });
    socket.close();
  });

  it("closes an authenticated socket when its short-lived token expires", async () => {
    const token = signWsToken({
      userId: "user-exp",
      channels: ["chatmesh:user:exp"],
      ttlSeconds: 1,
      audience: "laptop-ws-gateway",
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const closed = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("expired socket stayed open")),
        4000,
      );
      socket.on("open", () => socket.send(JSON.stringify({ type: "auth", token })));
      socket.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      socket.on("error", () => undefined);
    });
    // Regression: previously the socket stayed connected after token expiry.
    expect(await closed).toBe(4008);
  });

  it("rejects a token minted for a different gateway audience", async () => {
    const token = signWsToken({
      userId: "user-aud",
      channels: ["chatmesh:user:aud"],
      ttlSeconds: 60,
      audience: "some-other-node",
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const outcome = await new Promise<string>((resolve) => {
      socket.on("open", () => socket.send(JSON.stringify({ type: "auth", token })));
      socket.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string; reason?: string };
        if (msg.type === "auth.error") resolve(`${msg.type}:${msg.reason}`);
      });
      socket.on("close", () => resolve("closed"));
    });
    expect(outcome).toBe("auth.error:audience");
    socket.close();
  });

  it("rejects bad tokens and unauthenticated publish calls", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/publish`, {
      method: "POST",
      headers: {
        authorization: "Bearer wrong-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ channel: "x", event: "hint", payload: {} }),
    });
    expect(res.status).toBe(401);

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const outcome = await new Promise<string>((resolve) => {
      socket.on("open", () => {
        socket.send(JSON.stringify({ type: "auth", token: "not-a-valid-token" }));
      });
      socket.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type === "auth.error") resolve("auth.error");
      });
      socket.on("close", () => resolve("closed"));
    });
    expect(outcome).toBe("auth.error");
    socket.close();
  });
});
