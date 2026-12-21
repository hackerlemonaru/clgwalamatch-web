import { describe, expect, it, vi } from "vitest";
import {
  RealtimeConnectionManager,
  type ConnectResult,
  type ConnectionHandle,
  type Connector,
  type ManagerHandlers,
  type RealtimeStatus,
} from "./connection-manager";
import type { RealtimeClientConfig } from "./client-types";

function config(overrides: Partial<RealtimeClientConfig> = {}): RealtimeClientConfig {
  return {
    enabled: true,
    mode: "realtime",
    scopeKey: "user:u1",
    providers: [
      {
        id: "p1",
        adapter: "websocket",
        url: "wss://gw.invalid/ws",
        token: "a.b.c",
        channels: ["chatmesh:user:u1"],
      },
      {
        id: "p2",
        adapter: "websocket",
        url: "wss://gw2.invalid/ws",
        token: "d.e.f",
        channels: ["chatmesh:user:u1"],
      },
    ],
    ...overrides,
  };
}

type FakeHandle = ConnectionHandle & {
  closed: boolean;
  alive: boolean;
  fireLost: (reason: string, auth?: boolean) => void;
};

function fakeConnector() {
  const attempts: string[] = [];
  const handles: FakeHandle[] = [];
  const handlersById = new Map<string, ManagerHandlers>();
  let nextResult: ((providerId: string) => Promise<ConnectResult>) | null = null;

  const connect: Connector = async (provider, handlers) => {
    attempts.push(provider.id);
    handlersById.set(provider.id, handlers);
    if (nextResult) return nextResult(provider.id);
    const handle: FakeHandle = {
      closed: false,
      alive: true,
      expiresAt: null,
      close() {
        this.closed = true;
        this.alive = false;
      },
      isAlive() {
        return this.alive && !this.closed;
      },
      fireLost(reason: string, auth = false) {
        this.alive = false;
        handlers.onLost(reason, auth);
      },
    };
    handles.push(handle);
    return { handle };
  };
  return {
    connect,
    attempts,
    handles,
    handlersById,
    setNext(fn: ((providerId: string) => Promise<ConnectResult>) | null) {
      nextResult = fn;
    },
  };
}

function makeManager(
  connector: ReturnType<typeof fakeConnector>,
  extra: Record<string, unknown> = {},
) {
  return new RealtimeConnectionManager({
    connect: connector.connect,
    tabs: false,
    idleGraceMs: 20,
    baseBackoffMs: 5,
    maxBackoffMs: 40,
    authRetryDelayMs: 30,
    healthIntervalMs: 10,
    random: () => 0.5,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
    ...extra,
  });
}

async function wait(ms = 25) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function tick() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(check: () => boolean, timeout = 1000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await wait(5);
  }
  throw new Error("condition not reached");
}

describe("centralized realtime connection manager", () => {
  it("shares one connection across many subscribers and reference-counts cleanup", async () => {
    const connector = fakeConnector();
    const manager = makeManager(connector);
    manager.setConfig(config());
    const hints1: unknown[] = [];
    const hints2: unknown[] = [];

    const unsub1 = manager.subscribe((payload) => hints1.push(payload));
    const unsub2 = manager.subscribe((payload) => hints2.push(payload));
    await waitFor(() => manager.getState() === "connected");
    expect(connector.attempts).toEqual(["p1"]);
    expect(connector.handles).toHaveLength(1);

    connector.handlersById.get("p1")!.onHint({ v: 1, kind: "sync" });
    expect(hints1).toHaveLength(1);
    expect(hints2).toHaveLength(1);

    // Removing one subscriber must not close the shared connection.
    unsub1();
    await wait(35);
    expect(connector.handles[0]!.closed).toBe(false);
    expect(manager.getState()).toBe("connected");

    // Removing the last subscriber triggers delayed cleanup.
    unsub2();
    await wait(45);
    expect(connector.handles[0]!.closed).toBe(true);
    expect(manager.snapshot().listeners).toBe(0);
    expect(manager.getState()).toBe("disabled");
    manager.destroy();
  });

  it("handles hundreds of conversation navigations without growing live connections or listeners", async () => {
    const connector = fakeConnector();
    const manager = makeManager(connector, { idleGraceMs: 200 });
    const base = config();
    const hints: unknown[] = [];
    let unsub: (() => void) | null = null;
    let maxLive = 0;

    // Same user + user-only channel: the shared connection is reused across
    // features (ringer/thread) without reconnecting.
    for (let i = 0; i < 300; i += 1) {
      unsub = manager.subscribe(base, (payload) => hints.push(payload));
      if (i === 0) await waitFor(() => manager.getState() === "connected");
      unsub();
      unsub = null;
      maxLive = Math.max(maxLive, connector.handles.filter((h) => !h.closed).length);
      await tick();
      await tick();
    }
    expect(connector.handles).toHaveLength(1);
    expect(maxLive).toBe(1);
    expect(manager.snapshot().listeners).toBe(0);

    // Navigating between distinct conversation channels re-scopes the token;
    // old handles must be closed so live connections stay bounded to one.
    for (let i = 0; i < 100; i += 1) {
      const convConfig: RealtimeClientConfig = {
        ...base,
        providers: base.providers.map((p) => ({
          ...p,
          channels: ["chatmesh:user:u1", `chatmesh:conv:${i}`],
        })),
      };
      unsub = manager.subscribe(convConfig, (payload) => hints.push(payload));
      await tick();
      await tick();
      unsub();
      unsub = null;
      maxLive = Math.max(maxLive, connector.handles.filter((h) => !h.closed).length);
      expect(manager.snapshot().listeners).toBe(0);
      await tick();
      await tick();
    }
    expect(maxLive).toBeLessThanOrEqual(1);
    await wait(250);
    expect(connector.handles.filter((h) => !h.closed)).toHaveLength(0);
    expect(manager.snapshot().listeners).toBe(0);
    for (const handle of connector.handles) handle.close();
    manager.destroy();
  });

  it("switches to another provider after losing the connection", async () => {
    const connector = fakeConnector();
    const manager = makeManager(connector);
    manager.setConfig(config());
    const unsub = manager.subscribe(() => undefined);
    await waitFor(() => manager.getState() === "connected");
    expect(connector.attempts).toEqual(["p1"]);

    connector.handles[0]!.fireLost("network_down", false);
    // The state is no longer "connected" immediately after the loss.
    expect(manager.getState()).toBe("connecting");
    await waitFor(() => connector.attempts.length >= 2);
    await waitFor(() => manager.getState() === "connected");
    expect(connector.attempts[1]).toBe("p2");
    expect(connector.handles).toHaveLength(2);
    unsub();
    manager.destroy();
  });

  it("never reports connected when the transport is not alive", async () => {
    const connector = fakeConnector();
    const manager = makeManager(connector, {
      baseBackoffMs: 60,
      maxBackoffMs: 120,
      healthIntervalMs: 5,
    });
    manager.setConfig(config());
    const states: RealtimeStatus[] = [];
    manager.onStateChange((state) => states.push(state));
    const unsub = manager.subscribe(() => undefined);
    await waitFor(() => manager.getState() === "connected");

    // The transport silently dies without a callback; the health loop notices.
    connector.handles[0]!.alive = false;
    await waitFor(() => manager.getState() !== "connected");
    expect(states.at(-1)).not.toBe("connected");
    // A new connection was attempted after the unhealthy detection.
    await waitFor(() => connector.attempts.length >= 2);
    unsub();
    manager.destroy();
  });

  it("reconnects with backoff and stops looping on unrecoverable auth rejection", async () => {
    const connector = fakeConnector();
    connector.setNext(async () => ({ error: "auth", detail: "401" }));
    const manager = makeManager(connector, { authRetryDelayMs: 10_000 });
    manager.setConfig(config());
    const unsub = manager.subscribe(() => undefined);
    await waitFor(
      () => manager.snapshot().authBlocked || manager.getState() === "polling",
    );
    expect(manager.getState()).toBe("polling");
    // Every provider was tried once; no tight infinite reconnect loop.
    expect(connector.attempts).toEqual(["p1", "p2"]);
    await wait(60);
    expect(connector.attempts.length).toBeLessThanOrEqual(2);
    expect(manager.snapshot().authBlocked).toBe(true);
    unsub();
    manager.destroy();
  });

  it("applies config changes (new tokens/channels) instead of ignoring them", async () => {
    const connector = fakeConnector();
    const manager = makeManager(connector);
    manager.setConfig(config());
    const unsub = manager.subscribe(() => undefined);
    await waitFor(() => manager.getState() === "connected");
    expect(connector.handles[0]!.closed).toBe(false);

    manager.setConfig(
      config({
        providers: [
          {
            id: "p1",
            adapter: "websocket",
            url: "wss://gw.invalid/ws",
            token: "new.token.value",
            channels: ["chatmesh:user:u1", "chatmesh:conv:x"],
          },
        ],
      }),
    );
    await waitFor(() => connector.handles.length >= 2);
    expect(connector.handles[0]!.closed).toBe(true);
    expect(connector.attempts.at(-1)).toBe("p1");
    unsub();
    manager.destroy();
  });

  it("rejects expired websocket tokens and does not reconnect with them", async () => {
    const connector = fakeConnector();
    const expired = `${Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")}.sig`;
    const manager = makeManager(connector, { authRetryDelayMs: 10_000 });
    manager.setConfig(
      config({
        providers: [
          {
            id: "p1",
            adapter: "websocket",
            url: "wss://gw.invalid/ws",
            token: expired,
            channels: ["chatmesh:user:u1"],
            refreshUrl: "/api/chatmesh/realtime/token?provider=p1",
          },
        ],
      }),
    );
    const unsub = manager.subscribe(() => undefined);
    await waitFor(() => manager.getState() === "polling");
    // The connector was never called with the expired token.
    expect(connector.attempts).not.toContain("p1");
    expect(manager.snapshot().authBlocked).toBe(true);
    unsub();
    manager.destroy();
  });

  it("handles explicit disconnect and tab coordination fallback", async () => {
    const connector = fakeConnector();
    const manager = makeManager(connector);
    manager.setConfig(config());
    const unsub = manager.subscribe(() => undefined);
    await waitFor(() => manager.getState() === "connected");
    manager.disconnect();
    expect(connector.handles[0]!.closed).toBe(true);
    expect(manager.getState()).toBe("disabled");
    expect(manager.snapshot().listeners).toBe(0);
    unsub();
    manager.destroy();
  });

  it("uses a single leader connection across two tabs via BroadcastChannel", async () => {
    const bus = new Map<
      string,
      Set<{ onmessage: ((e: { data: unknown }) => void) | null }>
    >();
    const factory = (name: string) => {
      const channel = {
        onmessage: null as ((e: { data: unknown }) => void) | null,
        postMessage(message: unknown) {
          for (const peer of bus.get(name) ?? []) {
            if (peer !== channel) peer.onmessage?.({ data: message });
          }
        },
        close() {
          bus.get(name)?.delete(channel);
        },
      };
      if (!bus.has(name)) bus.set(name, new Set());
      bus.get(name)!.add(channel);
      return channel;
    };
    const tabA = new RealtimeConnectionManager({
      connect: fakeConnector().connect,
      tabs: true,
      broadcastFactory: factory,
      fetchImpl: (async () => new Response("{}")) as typeof fetch,
      baseBackoffMs: 5,
    });
    const connectorB = fakeConnector();
    const tabB = new RealtimeConnectionManager({
      connect: connectorB.connect,
      tabs: true,
      broadcastFactory: factory,
      fetchImpl: (async () => new Response("{}")) as typeof fetch,
      baseBackoffMs: 5,
    });
    tabA.setConfig(config());
    const unsubA = tabA.subscribe(() => undefined);
    await waitFor(() => tabA.getState() === "connected");
    tabB.setConfig(config());
    const receivedB: unknown[] = [];
    const unsubB = tabB.subscribe((payload) => receivedB.push(payload));
    await waitFor(() => tabB.getState() === "connected");
    // Follower tab B does not open its own provider connection.
    expect(connectorB.attempts).toHaveLength(0);
    expect(tabB.snapshot().isLeader).toBe(false);
    // Hints from the leader are relayed to follower listeners.
    tabA["handleHint"]({ v: 1, kind: "sync" });
    expect(receivedB).toHaveLength(1);
    unsubA();
    unsubB();
    tabA.destroy();
    tabB.destroy();
    void vi;
  });
});
