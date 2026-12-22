/**
 * Centralized ChatMesh realtime connection manager.
 *
 * One logical connection per signed-in user per browser tab, shared by every
 * feature (thread, inbox, call ringer, receipts). Across tabs, BroadcastChannel
 * leader election keeps a single provider connection and relays hints to
 * follower tabs; environments without BroadcastChannel (some Android WebViews)
 * safely fall back to one tab-local connection.
 *
 * Safety properties:
 * - no duplicate connections from multiple hooks/features
 * - reference-counted subscriptions with delayed idle cleanup
 * - explicit lifecycle: connecting -> connected -> reconnecting/polling
 * - connected status is only reported while the transport is actually alive
 * - exponential backoff with jitter; stops on unrecoverable auth rejection
 * - token expiry monitoring and credential refresh; never reconnects forever
 *   with an expired token
 * - network-change and visibility handling
 * - config changes (token, URL, channel list) are detected by fingerprint
 * - bounded listeners/subscriptions and listener cleanup
 */

import type { RealtimeClientConfig, RealtimeClientProvider } from "./client-types";

export type RealtimeStatus = "disabled" | "connecting" | "connected" | "polling";

export type RealtimeSubscription = (() => void) & {
  updateConfig(config: RealtimeClientConfig | null | undefined): void;
};

export type ConnectionHandle = {
  close(): void;
  isAlive(): boolean;
  expiresAt?: number | null;
};

export type ManagerHandlers = {
  onHint: (payload: unknown) => void;
  onLost: (reason: string, authError?: boolean) => void;
};

export type ConnectResult =
  | { handle: ConnectionHandle }
  | { error: "auth" | "network" | "timeout" | "disabled"; detail?: string };

export type Connector = (
  provider: RealtimeClientProvider,
  handlers: ManagerHandlers,
  options: { now: () => number },
) => Promise<ConnectResult>;

export type ManagerOptions = {
  connect?: Connector;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void;
  fetchImpl?: typeof fetch;
  /** Enable BroadcastChannel tab coordination (default: browser only). */
  tabs?: boolean;
  broadcastFactory?: (name: string) => BroadcastChannelLike | null;
  idleGraceMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  healthIntervalMs?: number;
  authRetryDelayMs?: number;
  scopeKey?: string;
  refreshConfig?: () => Promise<RealtimeClientConfig | null>;
};

export type BroadcastChannelLike = {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
};

export const REALTIME_LIMITS = {
  maxListeners: 64,
  maxProviders: 12,
  maxChannels: 50,
} as const;

function isAuthReason(reason: string): boolean {
  return /401|403|unauth|token|permission|expired|revoke|session/i.test(reason);
}

function decodeTokenExpiry(token: string): number | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    // Web Crypto-friendly fallback for environments without Buffer.
    try {
      const parts = token.split(".");
      if (parts.length < 2) return null;
      const base64 = parts[0]!.replace(/-/g, "+").replace(/_/g, "/");
      const json = typeof atob === "function" ? atob(base64) : "";
      const payload = JSON.parse(json || "{}") as { exp?: unknown };
      return typeof payload.exp === "number" ? payload.exp * 1000 : null;
    } catch {
      return null;
    }
  }
}

function providerConversationId(provider: RealtimeClientProvider): string | null {
  const raw =
    provider.adapter === "ably"
      ? provider.authUrl
      : provider.adapter === "supabase"
        ? provider.tokenUrl
        : (provider.refreshUrl ?? "");
  if (!raw) return null;
  try {
    const url = new URL(raw, "http://localhost");
    return url.searchParams.get("conversation");
  } catch {
    return null;
  }
}

function providerFingerprint(config: RealtimeClientConfig): string {
  return JSON.stringify({
    enabled: config.enabled,
    mode: config.mode,
    scopeKey: config.scopeKey ?? "",
    providers: config.providers.map((provider) => ({
      ...provider,
      channels: [...provider.channels],
    })),
  });
}

function sanitizeConfig(config: RealtimeClientConfig): RealtimeClientConfig {
  const providers = config.providers
    .slice(0, REALTIME_LIMITS.maxProviders)
    .map((provider) => ({
      ...provider,
      channels: [...new Set(provider.channels)].slice(0, REALTIME_LIMITS.maxChannels),
    })) as RealtimeClientProvider[];
  return { ...config, providers };
}

/* ----------------------------- transports ----------------------------- */

/** Relative realtime endpoints resolve against the page origin in a browser. */
function realtimeFetchOrigin(): string {
  return typeof window !== "undefined" && window.location?.origin
    ? window.location.origin
    : "http://localhost";
}

async function connectAblyProvider(
  provider: Extract<RealtimeClientProvider, { adapter: "ably" }>,
  handlers: ManagerHandlers,
): Promise<ConnectResult> {
  const { createClient } = await import("@ably/pubsub-device");
  if (provider.channels.length === 0) return { error: "disabled" };
  const origin =
    typeof window !== "undefined" && window.location
      ? window.location.origin
      : "http://localhost";
  const authUrl = new URL(provider.authUrl, origin).toString();
  const client = createClient({
    clientId: provider.clientId,
    authUrl,
    authMethod: "GET",
  } as never) as unknown as {
    connection: {
      state?: string;
      once(event: string): Promise<void>;
      on(event: string, cb: (arg?: unknown) => void): void;
    };
    channels: {
      get(name: string): {
        subscribe(
          event: string,
          cb: (message: { data?: unknown }) => void,
        ): Promise<void>;
      };
    };
    close(): void;
  };
  let closed = false;
  let lost = false;
  const fail = (reason: string) => {
    if (closed || lost) return;
    lost = true;
    handlers.onLost(reason, isAuthReason(reason));
  };
  client.connection.on("failed", (arg) => {
    const detail = JSON.stringify(arg ?? "").slice(0, 180);
    fail(`ably_failed_${detail}`);
  });
  client.connection.on("suspended", () => fail("ably_suspended"));
  client.connection.on("disconnected", () => fail("ably_disconnected"));
  try {
    const ready = (async () => {
      await client.connection.once("connected");
      await Promise.all(
        provider.channels.map(async (name) => {
          const channel = client.channels.get(name);
          await channel.subscribe("hint", (message) => {
            if (message && typeof message.data !== "undefined") {
              handlers.onHint(message.data);
            }
          });
        }),
      );
    })();
    const ok = await Promise.race([
      ready.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 9000)),
    ]);
    if (!ok) {
      closed = true;
      try {
        client.close();
      } catch {
        // ignore
      }
      return { error: "timeout" };
    }
    return {
      handle: {
        close() {
          if (closed) return;
          closed = true;
          try {
            client.close();
          } catch {
            // ignore
          }
        },
        isAlive() {
          return !closed && client.connection.state === "connected";
        },
        expiresAt: null,
      },
    };
  } catch (error) {
    closed = true;
    try {
      client.close();
    } catch {
      // ignore
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      error: isAuthReason(detail) ? "auth" : "network",
      detail: detail.slice(0, 160),
    };
  }
}

async function connectSupabaseProvider(
  provider: Extract<RealtimeClientProvider, { adapter: "supabase" }>,
  handlers: ManagerHandlers,
  options: { now: () => number; fetchImpl?: typeof fetch },
): Promise<ConnectResult> {
  const { createClient } = await import("@supabase/supabase-js");
  if (provider.channels.length === 0) return { error: "disabled" };
  const fetchImpl = options.fetchImpl ?? fetch;
  let token: string | null = null;
  if (provider.tokenUrl) {
    try {
      const res = await fetchImpl(provider.tokenUrl, {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (res.ok) {
        const body = (await res.json()) as {
          token?: string;
          data?: { token?: string };
        };
        token = body.token ?? body.data?.token ?? null;
      } else if (res.status === 401 || res.status === 403) {
        return { error: "auth", detail: `supabase_token_${res.status}` };
      }
    } catch {
      return { error: "network", detail: "supabase_token_network" };
    }
  }
  // Private channels require a scoped JWT. Never fall back to public broadcast.
  if (provider.private && !token)
    return { error: "auth", detail: "missing_private_token" };
  const client = createClient(provider.url, provider.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    realtime: { params: { eventsPerSecond: 10 } },
  }) as unknown as {
    channel(
      name: string,
      opts: { config: { private?: boolean; broadcast?: { self: boolean } } },
    ): {
      on(
        event: string,
        filter: { event: string },
        cb: (message: { payload?: unknown }) => void,
      ): unknown;
      subscribe(cb: (status: string) => void): unknown;
    };
    removeChannel(channel: unknown): Promise<unknown>;
    realtime: { setAuth(token: string): Promise<void> | void; disconnect(): void };
  };
  let closed = false;
  let lost = false;
  const channels: unknown[] = [];
  const cleanup = () => {
    for (const channel of channels) {
      try {
        void client.removeChannel(channel);
      } catch {
        // ignore
      }
    }
    try {
      void client.realtime.disconnect();
    } catch {
      // ignore
    }
  };
  if (token && typeof client.realtime.setAuth === "function") {
    try {
      await Promise.resolve(client.realtime.setAuth(token));
    } catch {
      cleanup();
      return { error: "auth", detail: "supabase_set_auth_failed" };
    }
  }
  return new Promise<ConnectResult>((resolve) => {
    let settled = false;
    const finish = (result: ConnectResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if ("error" in result) cleanup();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ error: "timeout", detail: "supabase_timeout" }),
      9000,
    );
    let subscribed = 0;
    for (const name of provider.channels) {
      const channel = client
        .channel(name, {
          config: { private: provider.private, broadcast: { self: false } },
        })
        .on("broadcast", { event: "hint" }, (message) => {
          if (message && typeof message.payload !== "undefined")
            handlers.onHint(message.payload);
        }) as { subscribe(cb: (status: string) => void): unknown };
      channels.push(channel);
      channel.subscribe((status: string) => {
        if (status === "SUBSCRIBED") {
          subscribed += 1;
          if (subscribed === provider.channels.length) {
            finish({
              handle: {
                close() {
                  if (closed) return;
                  closed = true;
                  cleanup();
                },
                isAlive() {
                  return !closed;
                },
                expiresAt: token ? decodeTokenExpiry(token) : null,
              },
            });
          }
        } else if (
          status === "CHANNEL_ERROR" ||
          status === "TIMED_OUT" ||
          status === "CLOSED"
        ) {
          if (closed || lost) return;
          if (!settled) {
            finish({
              error: status === "CHANNEL_ERROR" ? "auth" : "network",
              detail: `supabase_${status}`,
            });
          } else {
            lost = true;
            handlers.onLost(`supabase_${status}`, status === "CHANNEL_ERROR");
          }
        }
      });
    }
  });
}

async function connectWebSocketProvider(
  provider: Extract<RealtimeClientProvider, { adapter: "websocket" }>,
  handlers: ManagerHandlers,
  options: { now: () => number },
): Promise<ConnectResult> {
  if (typeof WebSocket === "undefined") return { error: "disabled" };
  return new Promise<ConnectResult>((resolve) => {
    let settled = false;
    let closedByUser = false;
    let lost = false;
    let socket: WebSocket | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let lastActivity = options.now();
    let expiresAt = decodeTokenExpiry(provider.token);

    const stopTimers = () => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
    };
    const closeSocket = () => {
      stopTimers();
      try {
        socket?.close();
      } catch {
        // ignore
      }
    };
    const fail = (error: "auth" | "network" | "timeout", detail: string) => {
      if (settled) return;
      settled = true;
      closedByUser = true;
      clearTimeout(timer);
      closeSocket();
      resolve({ error, detail });
    };
    const lostAfterConnect = (reason: string, authError: boolean) => {
      if (lost || closedByUser) return;
      lost = true;
      stopTimers();
      handlers.onLost(reason, authError);
    };
    const timer = setTimeout(() => fail("timeout", "ws_connect_timeout"), 9000);

    try {
      socket = new WebSocket(provider.url);
    } catch (error) {
      fail("network", String(error).slice(0, 120));
      return;
    }
    socket.onopen = () => {
      lastActivity = options.now();
      socket?.send(
        JSON.stringify({
          type: "auth",
          token: provider.token,
          channels: provider.channels,
        }),
      );
    };
    socket.onmessage = (event) => {
      lastActivity = options.now();
      let message: {
        type?: string;
        event?: string;
        payload?: unknown;
        reason?: string;
        expiresAt?: number;
      };
      try {
        message = JSON.parse(String(event.data)) as typeof message;
      } catch {
        return;
      }
      if (message.type === "auth.ok") {
        settled = true;
        clearTimeout(timer);
        if (typeof message.expiresAt === "number") expiresAt = message.expiresAt;
        else if (expiresAt === null) expiresAt = decodeTokenExpiry(provider.token);
        startPing();
        resolve({
          handle: {
            close() {
              if (closedByUser) return;
              closedByUser = true;
              closeSocket();
            },
            isAlive() {
              return (
                !closedByUser &&
                socket?.readyState === 1 &&
                options.now() - lastActivity < 60_000
              );
            },
            expiresAt,
          },
        });
        return;
      }
      if (message.type === "auth.error") {
        fail("auth", `ws_auth_${message.reason ?? "rejected"}`);
        return;
      }
      if (message.type === "pong") return;
      if (message.type === "event" && message.event === "hint") {
        handlers.onHint(message.payload);
      }
    };
    socket.onerror = () => {
      if (!settled) fail("network", "ws_error");
      else lostAfterConnect("ws_error", false);
    };
    socket.onclose = (event) => {
      stopTimers();
      if (!settled) {
        // 4003 unauthorized, 4008 token expired, 4029 capacity
        const code = event.code;
        const auth = code === 4003 || code === 4008 || code === 4001;
        fail(auth ? "auth" : "network", `ws_close_${code}`);
        return;
      }
      if (closedByUser || lost) return;
      const code = event.code;
      const auth = code === 4003 || code === 4008;
      lostAfterConnect(`ws_close_${code}`, auth);
    };
    function startPing() {
      stopTimers();
      pingTimer = setInterval(() => {
        if (!socket || socket.readyState !== 1) return;
        if (options.now() - lastActivity > 55_000) {
          lostAfterConnect("heartbeat_timeout", false);
          closeSocket();
          return;
        }
        try {
          socket.send(JSON.stringify({ type: "ping" }));
        } catch {
          // close handler will run
        }
      }, 20_000);
      (pingTimer as unknown as { unref?: () => void }).unref?.();
    }
  });
}

export const defaultConnector: Connector = async (provider, handlers, options) => {
  try {
    if (provider.adapter === "ably") return await connectAblyProvider(provider, handlers);
    if (provider.adapter === "supabase") {
      return await connectSupabaseProvider(provider, handlers, {
        now: options.now,
        fetchImpl: typeof fetch !== "undefined" ? fetch : undefined,
      });
    }
    return await connectWebSocketProvider(provider, handlers, options);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      error: isAuthReason(detail) ? "auth" : "network",
      detail: detail.slice(0, 160),
    };
  }
};

/* --------------------------- manager --------------------------- */

type Subscriber = {
  id: number;
  onHint: (payload: unknown) => void;
  config?: RealtimeClientConfig;
};

type RefreshProviderResult = {
  provider: RealtimeClientProvider;
  changed: boolean;
};

type PendingAllocation = {
  providerId: string;
  allocationId: string;
  connectionId: string;
  grant: string;
  expiresAt: number;
};

export type RealtimeManagerMetrics = {
  allocationRequests: number;
  tokenRequests: number;
  tokenRequestsDeduped: number;
  attaches: number;
  detaches: number;
  attachFailures: number;
};

const globalForRealtimeFlight = globalThis as unknown as {
  __cwmRealtimeTokenFlight?: Map<string, Promise<RefreshProviderResult>>;
};
function tokenFlight(): Map<string, Promise<RefreshProviderResult>> {
  if (!globalForRealtimeFlight.__cwmRealtimeTokenFlight) {
    globalForRealtimeFlight.__cwmRealtimeTokenFlight = new Map();
  }
  return globalForRealtimeFlight.__cwmRealtimeTokenFlight;
}

export class RealtimeConnectionManager {
  private readonly connect: Connector;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly setIntervalFn: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (timer: ReturnType<typeof setInterval>) => void;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly idleGraceMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly healthIntervalMs: number;
  private readonly authRetryDelayMs: number;
  private readonly tabsEnabled: boolean;
  private readonly broadcastFactory:
    ((name: string) => BroadcastChannelLike | null) | null;
  readonly scopeKey: string;
  refreshConfig?: () => Promise<RealtimeClientConfig | null>;

  private subscribers = new Map<number, Subscriber>();
  private stateListeners = new Set<(state: RealtimeStatus) => void>();
  private nextSubId = 1;
  private defaultConfig: RealtimeClientConfig | null = null;
  private refreshOverride: RealtimeClientConfig | null = null;
  private fingerprint = "";
  private state: RealtimeStatus = "disabled";
  private connection: ConnectionHandle | null = null;
  private connectionProviderId: string | null = null;
  private connectionId: string | null = null;
  private readonly pendingSessionEnds = new Set<string>();
  private flushingSessionEnds = false;
  private providerIndex = 0;
  private attempt = 0;
  private authBlocked = false;
  private authRefreshTried = false;
  private connecting = false;
  private reconcileQueued = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;
  private pendingAllocation: PendingAllocation | null = null;
  private readonly metrics: RealtimeManagerMetrics = {
    allocationRequests: 0,
    tokenRequests: 0,
    tokenRequestsDeduped: 0,
    attaches: 0,
    detaches: 0,
    attachFailures: 0,
  };

  // Tab coordination (BroadcastChannel leader election).
  private bc: BroadcastChannelLike | null = null;
  private tabId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  private isLeader = true;
  private leaderSeenAt = 0;
  private leaderHeartbeat: ReturnType<typeof setInterval> | null = null;
  private leaderWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private tabStartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ManagerOptions = {}) {
    this.connect = options.connect ?? defaultConnector;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
    this.setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearIntervalFn ?? ((timer) => clearInterval(timer));
    this.fetchImpl =
      options.fetchImpl ??
      (typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined);
    this.idleGraceMs = options.idleGraceMs ?? 5000;
    this.baseBackoffMs = options.baseBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.healthIntervalMs = options.healthIntervalMs ?? 20_000;
    this.authRetryDelayMs = options.authRetryDelayMs ?? 60_000;
    this.scopeKey = options.scopeKey ?? "default";
    this.refreshConfig = options.refreshConfig;
    const browser =
      typeof window !== "undefined" && typeof BroadcastChannel !== "undefined";
    this.tabsEnabled = options.tabs ?? browser;
    this.broadcastFactory =
      options.broadcastFactory ??
      (this.tabsEnabled
        ? (name) => {
            try {
              return new BroadcastChannel(name) as unknown as BroadcastChannelLike;
            } catch {
              return null;
            }
          }
        : null);
  }

  getState(): RealtimeStatus {
    return this.state;
  }

  /** Attach/detach and token-amplification counters (Task 3 / B62). */
  getMetrics(): RealtimeManagerMetrics {
    return { ...this.metrics };
  }

  onStateChange(listener: (state: RealtimeStatus) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private setState(next: RealtimeStatus): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      try {
        listener(next);
      } catch {
        // listener errors must not break the manager
      }
    }
  }

  /** Standalone config setter (tests or single-consumer usage). */
  setConfig(config: RealtimeClientConfig | null | undefined): void {
    this.defaultConfig = config ? sanitizeConfig(config) : null;
    this.reconcileConfig();
  }

  /**
   * Registers a hint listener, optionally with its own config. Multiple
   * features share one connection; the widest config among subscribers wins
   * (e.g. a thread with a conversation channel beats the user-only ringer).
   */
  subscribe(onHint: (payload: unknown) => void): RealtimeSubscription;
  subscribe(
    config: RealtimeClientConfig | null | undefined,
    onHint: (payload: unknown) => void,
  ): RealtimeSubscription;
  subscribe(
    configOrHint: RealtimeClientConfig | null | undefined | ((payload: unknown) => void),
    maybeHint?: (payload: unknown) => void,
  ): RealtimeSubscription {
    const config = typeof configOrHint === "function" ? undefined : configOrHint;
    const onHint = typeof configOrHint === "function" ? configOrHint : maybeHint!;
    const noop = Object.assign(() => undefined, { updateConfig: () => undefined });
    if (this.subscribers.size >= REALTIME_LIMITS.maxListeners) {
      return noop;
    }
    const id = this.nextSubId++;
    this.subscribers.set(id, {
      id,
      onHint,
      config: config ? sanitizeConfig(config) : undefined,
    });
    if (this.idleTimer) {
      this.clearTimer(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.destroyed) return noop;
    this.ensureTabs();
    this.reconcileConfig();
    let active = true;
    const unsubscribe = (() => {
      if (!active) return;
      active = false;
      this.subscribers.delete(id);
      if (this.subscribers.size === 0) this.scheduleIdleCleanup();
    }) as RealtimeSubscription;
    unsubscribe.updateConfig = (nextConfig) => {
      if (!active) return;
      const sub = this.subscribers.get(id);
      if (!sub) return;
      sub.config = nextConfig ? sanitizeConfig(nextConfig) : undefined;
      if (nextConfig?.enabled) {
        // A newer enabled config supersedes any stale refresh override.
        this.refreshOverride = null;
      }
      this.reconcileConfig();
    };
    return unsubscribe;
  }

  /**
   * Effective config is the union of every subscriber's config. Providers are
   * merged by id, channels unioned; the auth/token URL from the config that
   * carries the most channels (the conversation-scoped one) is kept so the
   * connection token covers all merged channels.
   */
  private effectiveConfig(): RealtimeClientConfig | null {
    if (this.refreshOverride) return this.refreshOverride;
    const configs: RealtimeClientConfig[] = [];
    if (this.defaultConfig) configs.push(this.defaultConfig);
    for (const sub of this.subscribers.values()) {
      if (sub.config) configs.push(sub.config);
    }
    if (configs.length === 0) return null;
    const enabledConfigs = configs.filter((config) => config.enabled);
    if (enabledConfigs.length === 0) {
      const first = configs[0]!;
      return { ...first, providers: [] };
    }
    const providers = new Map<string, RealtimeClientProvider>();
    let mode = enabledConfigs[0]!.mode;
    const scopeKey = enabledConfigs[0]!.scopeKey;
    for (const config of enabledConfigs) {
      mode = config.mode;
      for (const provider of config.providers) {
        const existing = providers.get(provider.id);
        if (!existing) {
          providers.set(provider.id, {
            ...provider,
            channels: [...new Set(provider.channels)],
          } as RealtimeClientProvider);
          continue;
        }
        const mergedChannels = [...new Set([...existing.channels, ...provider.channels])];
        const richer =
          provider.channels.length > existing.channels.length ? provider : existing;
        providers.set(provider.id, {
          ...richer,
          channels: mergedChannels,
        } as RealtimeClientProvider);
      }
    }
    const merged = {
      ...enabledConfigs[0]!,
      mode,
      scopeKey,
      enabled: true,
      providers: [...providers.values()],
    };
    return sanitizeConfig(merged);
  }

  private reconcileConfig(): void {
    const config = this.effectiveConfig();
    const nextFingerprint = config ? providerFingerprint(config) : "off";
    if (nextFingerprint === this.fingerprint) return;
    if (this.connecting) {
      // Never tear down or release a pending allocation while its token is
      // still being fetched; reconcile again after this attempt finishes.
      this.reconcileQueued = true;
      return;
    }
    this.authBlocked = false;
    this.authRefreshTried = false;
    this.attempt = 0;
    this.providerIndex = 0;
    // Config changes (token, URL, channels, providers) require a fresh
    // connection; stale configs were ignored before Phase 4.
    this.teardownConnection();
    if (!config || !config.enabled || config.providers.length === 0) {
      this.fingerprint = nextFingerprint;
      this.setState(config?.enabled ? "polling" : "disabled");
      return;
    }
    if (this.subscribers.size === 0) {
      // No consumer is listening yet. Keep the fingerprint cleared so the
      // first subscribe() actually opens the connection.
      this.fingerprint = "";
      this.setState("disabled");
      return;
    }
    this.fingerprint = nextFingerprint;
    if (this.tabsEnabled) this.startLeaderElection();
    else this.beginConnect();
  }

  private scheduleIdleCleanup(): void {
    if (this.idleTimer) return;
    this.idleTimer = this.setTimer(() => {
      this.idleTimer = null;
      if (this.subscribers.size > 0) return;
      this.teardownConnection();
      this.teardownTabs(true);
      this.setState("disabled");
      this.fingerprint = "";
    }, this.idleGraceMs);
  }

  /* ------------------------- tab coordination ------------------------- */

  private ensureTabs(): void {
    if (!this.tabsEnabled || !this.broadcastFactory || this.bc) return;
    const bc = this.broadcastFactory(`chatmesh-rt:${this.scopeKey}`);
    if (!bc) return;
    this.bc = bc;
    bc.onmessage = (event) => this.handleTabMessage(event.data);
  }

  private handleTabMessage(data: unknown): void {
    if (!data || typeof data !== "object") return;
    const msg = data as {
      type?: string;
      tabId?: string;
      payload?: unknown;
      at?: number;
      config?: RealtimeClientConfig;
    };
    if (!msg.type || msg.tabId === this.tabId) return;
    if (msg.type === "leader") {
      this.leaderSeenAt = this.now();
      if (this.isLeader) {
        this.isLeader = false;
        this.teardownConnection();
      }
      if (this.subscribers.size > 0) {
        if (msg.config) this.adoptLeaderConfig(msg.config);
        this.setState(this.subscribers.size > 0 ? "connected" : "disabled");
      }
      return;
    }
    if (msg.type === "hello") {
      if (this.isLeader)
        this.postTab({
          type: "leader",
          tabId: this.tabId,
          config: this.effectiveConfig() ?? undefined,
        });
      return;
    }
    if (msg.type === "hint") {
      if (!this.isLeader) this.deliverHint(msg.payload);
      return;
    }
    if (msg.type === "bye") {
      this.leaderSeenAt = 0;
      if (!this.isLeader) this.scheduleLeaderTakeover();
    }
  }

  private adoptLeaderConfig(config: RealtimeClientConfig): void {
    // Followers adopt the leader's channel set so all tabs show consistent state.
    if (!this.refreshOverride) this.refreshOverride = sanitizeConfig(config);
  }

  private postTab(message: unknown): void {
    try {
      this.bc?.postMessage(message);
    } catch {
      // ignore
    }
  }

  private startLeaderElection(): void {
    if (!this.tabsEnabled) {
      this.beginConnect();
      return;
    }
    if (!this.bc) {
      this.isLeader = true;
      this.beginConnect();
      return;
    }
    if (this.isLeader && this.connection) return;
    if (this.leaderHeartbeat) {
      this.clearIntervalFn(this.leaderHeartbeat);
      this.leaderHeartbeat = null;
    }
    this.postTab({ type: "hello", tabId: this.tabId });
    if (this.tabStartTimer) this.clearTimer(this.tabStartTimer);
    this.tabStartTimer = this.setTimer(() => {
      this.tabStartTimer = null;
      if (this.destroyed || this.subscribers.size === 0) return;
      if (!this.isLeader && this.now() - this.leaderSeenAt < 4000) return;
      this.becomeLeader();
    }, 300);
  }

  private scheduleLeaderTakeover(): void {
    if (this.leaderWaitTimer) this.clearTimer(this.leaderWaitTimer);
    this.leaderWaitTimer = this.setTimer(() => {
      this.leaderWaitTimer = null;
      if (this.destroyed || this.subscribers.size === 0) return;
      if (!this.isLeader && this.now() - this.leaderSeenAt < 6000) return;
      this.becomeLeader();
    }, 1200);
  }

  private becomeLeader(): void {
    this.isLeader = true;
    this.adoptLeaderConfig(
      this.effectiveConfig() ?? { enabled: false, mode: "polling", providers: [] },
    );
    this.postTab({
      type: "leader",
      tabId: this.tabId,
      config: this.effectiveConfig() ?? undefined,
    });
    if (this.leaderHeartbeat) this.clearIntervalFn(this.leaderHeartbeat);
    this.leaderHeartbeat = this.setIntervalFn(() => {
      if (!this.isLeader) return;
      this.postTab({
        type: "leader",
        tabId: this.tabId,
        config: this.effectiveConfig() ?? undefined,
      });
    }, 2000);
    (this.leaderHeartbeat as unknown as { unref?: () => void }).unref?.();
    this.beginConnect();
  }

  private teardownTabs(bye: boolean): void {
    if (bye) this.postTab({ type: "bye", tabId: this.tabId });
    if (this.leaderHeartbeat) {
      this.clearIntervalFn(this.leaderHeartbeat);
      this.leaderHeartbeat = null;
    }
    if (this.leaderWaitTimer) {
      this.clearTimer(this.leaderWaitTimer);
      this.leaderWaitTimer = null;
    }
    if (this.tabStartTimer) {
      this.clearTimer(this.tabStartTimer);
      this.tabStartTimer = null;
    }
    if (this.bc) {
      try {
        this.bc.close();
      } catch {
        // ignore
      }
      this.bc = null;
    }
    this.isLeader = true;
  }

  /* ------------------------- connection lifecycle ------------------------- */

  private deliverHint(payload: unknown): void {
    for (const sub of this.subscribers.values()) {
      try {
        sub.onHint(payload);
      } catch {
        // listener errors must not break other subscribers
      }
    }
  }

  private beginConnect(): void {
    if (this.destroyed || this.subscribers.size === 0) return;
    if (!this.isLeader && this.tabsEnabled) return;
    const config = this.effectiveConfig();
    if (!config || !config.enabled || config.providers.length === 0) {
      this.setState(config?.enabled ? "polling" : "disabled");
      return;
    }
    if (this.connecting || this.connection) return;
    this.setState("connecting");
    void this.tryProviders(config);
  }

  private async tryProviders(config: RealtimeClientConfig): Promise<void> {
    this.connecting = true;
    try {
      let currentConfig = config;
      const count = config.providers.length;
      let lastError: "auth" | "network" | "timeout" | "disabled" = "network";
      let allAuth = true;
      for (let offset = 0; offset < count; offset += 1) {
        if (this.destroyed || this.subscribers.size === 0) return;
        if (!this.isLeader && this.tabsEnabled) return;
        const index = (this.providerIndex + offset) % count;
        const provider = currentConfig.providers[index]!;
        // B47/B54: a provider never bootstraps or reconnects without an active
        // server allocation + signed grant. Allocation reserves quota first and
        // returns the grant that every token endpoint requires. Ably and
        // Supabase use the same credential path as the WebSocket gateway.
        const needsCredentials =
          provider.adapter === "websocket"
            ? provider.token === "" || this.isTokenExpired(provider.token)
            : provider.adapter === "ably"
              ? !provider.authUrl.includes("allocation=") ||
                this.pendingAllocation?.providerId !== provider.id
              : provider.adapter === "supabase"
                ? !provider.tokenUrl.includes("allocation=") ||
                  this.pendingAllocation?.providerId !== provider.id
                : false;
        if (needsCredentials) {
          const refreshed = await this.refreshProviderToken(provider);
          if (refreshed.changed) {
            this.applyRefreshedProvider(index, refreshed.provider, provider);
            currentConfig = this.effectiveConfig() ?? currentConfig;
            // Retry this same provider now that fresh credentials arrived.
            offset -= 1;
            continue;
          }
          // Expired/unavailable credentials with no refresh: never call
          // connect() with them, and move on to the next eligible provider.
          lastError = "auth";
          continue;
        }
        const result = await this.connect(
          provider,
          {
            onHint: (payload) => this.handleHint(payload),
            onLost: (reason, authError) =>
              this.handleLost(reason, authError ?? isAuthReason(reason)),
          },
          { now: this.now },
        );
        if (this.destroyed || this.subscribers.size === 0) {
          if ("handle" in result) result.handle.close();
          if ("error" in result) this.releasePendingAllocation(provider.id);
          return;
        }
        if ("handle" in result) {
          this.connection = result.handle;
          this.connectionProviderId = provider.id;
          const allocation =
            this.pendingAllocation && this.pendingAllocation.providerId === provider.id
              ? this.pendingAllocation
              : null;
          this.connectionId =
            allocation?.connectionId ??
            `rt-${this.random().toString(36).slice(2)}-${this.now().toString(36)}`;
          this.providerIndex = index;
          this.attempt = 0;
          this.authRefreshTried = false;
          this.authBlocked = false;
          this.setState("connected");
          this.startHealthLoop();
          this.reportSession(provider, true, allocation);
          void this.flushSessionEnds();
          return;
        }
        lastError = result.error;
        // Connection establishment failed: release the reservation immediately
        // instead of waiting for lease expiry (B47).
        this.releasePendingAllocation(provider.id);
        // A failure on one provider must not stop the other eligible providers
        // from being tried (e.g. one account's credentials revoked).
        allAuth = allAuth && result.error === "auth";
        if (result.error === "auth") {
          const refreshed = await this.refreshProviderToken(provider);
          if (refreshed.changed && !this.authRefreshTried) {
            this.authRefreshTried = true;
            this.applyRefreshedProvider(index, refreshed.provider, provider);
            // Immediately retry the same provider with fresh credentials.
            offset -= 1;
            continue;
          }
        }
      }
      if (lastError === "auth" && allAuth) {
        // Every provider rejected credentials. Try refreshing the whole
        // config once (e.g. renewed session cookie), otherwise stop and wait
        // for a credential/config change instead of looping with bad tokens.
        this.authBlocked = true;
        if (!this.authRefreshTried && this.refreshConfig) {
          this.authRefreshTried = true;
          try {
            const refreshedConfig = await this.refreshConfig();
            if (refreshedConfig && refreshedConfig.enabled) {
              const nextFingerprint = providerFingerprint(refreshedConfig);
              if (nextFingerprint !== this.fingerprint) {
                this.refreshOverride = sanitizeConfig(refreshedConfig);
                this.fingerprint = nextFingerprint;
                this.authBlocked = false;
                this.authRefreshTried = false;
                this.attempt = 0;
                const next = this.effectiveConfig();
                if (next) {
                  this.connecting = false;
                  await this.tryProviders(next);
                  return;
                }
              }
            }
          } catch {
            // stay authBlocked
          }
        }
        this.setState("polling");
        this.scheduleReconnect(this.authRetryDelayMs);
      } else {
        // Provider switch + exponential backoff with jitter.
        this.providerIndex = (this.providerIndex + 1) % count;
        this.setState("connecting");
        this.scheduleReconnect(undefined, lastError);
      }
    } finally {
      this.connecting = false;
      if (this.reconcileQueued && !this.destroyed) {
        this.reconcileQueued = false;
        this.reconcileConfig();
      }
    }
  }

  private isTokenExpired(token: string, skewMs = 30_000): boolean {
    const exp = decodeTokenExpiry(token);
    return exp !== null && exp - skewMs <= this.now();
  }

  private async refreshProviderToken(
    provider: RealtimeClientProvider,
  ): Promise<RefreshProviderResult> {
    const baseUrl =
      provider.adapter === "ably"
        ? provider.authUrl
        : provider.adapter === "supabase"
          ? provider.tokenUrl
          : provider.refreshUrl;
    if (!baseUrl) return { provider, changed: false };
    const conversationId = providerConversationId(provider);
    const key = `${this.scopeKey}:${provider.id}:${conversationId ?? ""}`;
    const inflight = tokenFlight();
    const existing = inflight.get(key);
    if (existing) {
      // Single-flight across managers and rapid refresh/reconnect calls.
      this.metrics.tokenRequestsDeduped += 1;
      const resolved = await existing;
      return {
        provider: resolved.provider.id === provider.id ? resolved.provider : provider,
        changed: resolved.changed && resolved.provider.id === provider.id,
      };
    }
    const task = this.acquireProviderCredentials(provider, conversationId);
    inflight.set(key, task);
    try {
      return await task;
    } finally {
      if (inflight.get(key) === task) inflight.delete(key);
    }
  }

  /**
   * Allocates a server-side connection/channel reservation (atomic quota
   * enforcement) and returns provider credentials bound to the signed grant:
   * - websocket: short-lived signed token
   * - Ably: authUrl with allocation + grant for the SDK TokenRequest fetch
   * - Supabase: tokenUrl with allocation + grant for the private JWT fetch
   */
  private async acquireProviderCredentials(
    provider: RealtimeClientProvider,
    conversationId: string | null,
  ): Promise<RefreshProviderResult> {
    const baseUrl =
      provider.adapter === "ably"
        ? provider.authUrl
        : provider.adapter === "supabase"
          ? provider.tokenUrl
          : provider.refreshUrl;
    try {
      const fetchImpl = this.fetchImpl;
      if (!fetchImpl || !baseUrl) return { provider, changed: false };
      const tokenEndpoint = new URL(baseUrl, realtimeFetchOrigin());
      const allocateEndpoint = new URL(tokenEndpoint.toString());
      allocateEndpoint.pathname = allocateEndpoint.pathname.replace(
        /\/realtime\/token$/,
        "/realtime/session/allocate",
      );
      allocateEndpoint.search = "";
      this.metrics.allocationRequests += 1;
      const allocRes = await fetchImpl(allocateEndpoint.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({
          providerId: provider.id,
          ...(conversationId ? { conversationId } : {}),
        }),
      });
      if (!allocRes.ok) return { provider, changed: false };
      const allocBody = (await allocRes.json()) as {
        ok?: boolean;
        data?: {
          allocationId?: string;
          connectionId?: string;
          grant?: string;
          channels?: string[];
          expiresAt?: string;
        };
      };
      const alloc = allocBody.data;
      if (!allocBody.ok || !alloc?.allocationId || !alloc.connectionId || !alloc.grant) {
        return { provider, changed: false };
      }
      if (
        this.pendingAllocation &&
        this.pendingAllocation.connectionId !== alloc.connectionId
      ) {
        void this.releaseAllocation(this.pendingAllocation.connectionId);
      }
      const tokenUrl = new URL(baseUrl, realtimeFetchOrigin());
      tokenUrl.searchParams.set("provider", provider.id);
      tokenUrl.searchParams.set("allocation", alloc.allocationId);
      tokenUrl.searchParams.set("grant", alloc.grant);
      const expiresAtMs = Date.parse(alloc.expiresAt ?? "");
      const pendingAllocation: PendingAllocation = {
        providerId: provider.id,
        allocationId: alloc.allocationId,
        connectionId: alloc.connectionId,
        grant: alloc.grant,
        expiresAt: Number.isFinite(expiresAtMs) ? expiresAtMs : this.now() + 600_000,
      };
      if (provider.adapter === "ably") {
        // The Ably SDK performs the GET itself and receives a signed TokenRequest.
        this.pendingAllocation = pendingAllocation;
        return {
          provider: {
            ...provider,
            authUrl: tokenUrl.toString(),
            channels:
              Array.isArray(alloc.channels) && alloc.channels.length > 0
                ? alloc.channels
                : provider.channels,
          },
          changed: true,
        };
      }
      if (provider.adapter === "supabase") {
        // The Supabase connector fetches this URL for a fresh private JWT.
        this.pendingAllocation = pendingAllocation;
        return {
          provider: {
            ...provider,
            tokenUrl: tokenUrl.toString(),
            channels:
              Array.isArray(alloc.channels) && alloc.channels.length > 0
                ? alloc.channels
                : provider.channels,
          },
          changed: true,
        };
      }
      this.metrics.tokenRequests += 1;
      const res = await fetchImpl(tokenUrl.toString(), {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!res.ok) {
        await this.releaseAllocation(alloc.connectionId);
        return { provider, changed: false };
      }
      const body = (await res.json()) as {
        ok?: boolean;
        token?: string;
        expiresAt?: number;
        channels?: string[];
        data?: { token?: string };
      };
      const token = body.token ?? body.data?.token;
      if (!token) {
        await this.releaseAllocation(alloc.connectionId);
        return { provider, changed: false };
      }
      const bodyExpiresAt =
        typeof body.expiresAt === "number" ? body.expiresAt : expiresAtMs;
      this.pendingAllocation = {
        ...pendingAllocation,
        expiresAt: Number.isFinite(bodyExpiresAt)
          ? bodyExpiresAt
          : pendingAllocation.expiresAt,
      };
      const channels =
        Array.isArray(body.channels) && body.channels.length > 0
          ? body.channels
          : Array.isArray(alloc.channels) && alloc.channels.length > 0
            ? alloc.channels
            : provider.channels;
      return {
        provider: { ...provider, token, channels },
        changed: token !== provider.token,
      };
    } catch {
      return { provider, changed: false };
    }
  }

  private async releaseAllocation(connectionId: string): Promise<void> {
    if (!this.fetchImpl) return;
    try {
      await this.fetchImpl("/api/chatmesh/realtime/session", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        body: JSON.stringify({ connectionId }),
      });
    } catch {
      // release failure is recovered by lease expiry
    }
  }

  private releasePendingAllocation(providerId: string): void {
    const pending = this.pendingAllocation;
    if (!pending || pending.providerId !== providerId) return;
    this.pendingAllocation = null;
    void this.releaseAllocation(pending.connectionId);
  }

  private applyRefreshedProvider(
    index: number,
    next: RealtimeClientProvider,
    previous: RealtimeClientProvider,
  ): void {
    const config = this.effectiveConfig();
    if (!config) return;
    const providers = [...config.providers];
    providers[index] = next;
    const updated = { ...config, providers };
    this.refreshOverride = updated;
    const oldKey = JSON.stringify(previous);
    const newKey = JSON.stringify(next);
    if (oldKey !== newKey) {
      this.fingerprint = providerFingerprint(updated);
    }
  }

  private handleHint(payload: unknown): void {
    if (this.isLeader) {
      this.postTab({ type: "hint", tabId: this.tabId, payload });
    }
    this.deliverHint(payload);
  }

  private handleLost(reason: string, authError: boolean): void {
    const providerId = this.connectionProviderId;
    const config = this.effectiveConfig();
    this.teardownConnection();
    if (this.destroyed || this.subscribers.size === 0) return;
    if (authError) {
      this.authBlocked = true;
      this.setState("polling");
      if (config && providerId) {
        const index = config.providers.findIndex((p) => p.id === providerId);
        if (index >= 0) {
          void this.refreshProviderToken(config.providers[index]!).then((refreshed) => {
            if (refreshed.changed) {
              this.applyRefreshedProvider(
                index,
                refreshed.provider,
                config.providers[index]!,
              );
              this.authBlocked = false;
              this.attempt = 0;
              this.scheduleReconnect(0);
            }
          });
        }
      }
      this.scheduleReconnect(this.authRetryDelayMs);
      return;
    }
    if (config && config.providers.length > 1) {
      this.providerIndex = (this.providerIndex + 1) % config.providers.length;
    }
    this.setState("connecting");
    this.scheduleReconnect();
    void reason;
  }

  private scheduleReconnect(fixedDelayMs?: number, _lastError?: string): void {
    if (this.reconnectTimer) return;
    if (this.destroyed || this.subscribers.size === 0) return;
    if (!this.isLeader && this.tabsEnabled) return;
    const delay =
      fixedDelayMs !== undefined
        ? fixedDelayMs
        : Math.min(
            this.maxBackoffMs,
            this.baseBackoffMs * 2 ** Math.min(8, this.attempt),
          ) *
          (0.5 + this.random() * 0.5);
    this.attempt += 1;
    this.reconnectTimer = this.setTimer(
      () => {
        this.reconnectTimer = null;
        if (this.destroyed || this.subscribers.size === 0) return;
        if (!this.isLeader && this.tabsEnabled) return;
        if (this.authBlocked && fixedDelayMs === undefined) return;
        if (this.authBlocked) {
          // Safety retry only after the slow delay; try a credential refresh first.
          void this.authRefreshAndRetry();
          return;
        }
        this.beginConnect();
      },
      Math.max(0, Math.round(delay)),
    );
  }

  private async authRefreshAndRetry(): Promise<void> {
    const config = this.effectiveConfig();
    if (config && this.refreshConfig) {
      try {
        const refreshed = await this.refreshConfig();
        if (refreshed && refreshed.enabled) {
          this.refreshOverride = sanitizeConfig(refreshed);
          this.fingerprint = providerFingerprint(refreshed);
          this.authBlocked = false;
          this.authRefreshTried = false;
          this.attempt = 0;
        }
      } catch {
        // stay blocked
      }
    }
    if (!this.authBlocked) this.beginConnect();
    else this.setState("polling");
  }

  private startHealthLoop(): void {
    if (this.healthTimer) this.clearIntervalFn(this.healthTimer);
    this.healthTimer = this.setIntervalFn(() => {
      void this.flushSessionEnds();
      const handle = this.connection;
      if (!handle) return;
      if (handle.expiresAt && handle.expiresAt - 45_000 <= this.now()) {
        void this.refreshActiveToken();
        return;
      }
      if (!handle.isAlive()) {
        this.handleLost("unhealthy", false);
      }
    }, this.healthIntervalMs);
    (this.healthTimer as unknown as { unref?: () => void }).unref?.();
  }

  private async refreshActiveToken(): Promise<void> {
    const config = this.effectiveConfig();
    if (!config || !this.connectionProviderId) {
      this.handleLost("token_expiry_no_refresh", true);
      return;
    }
    const index = config.providers.findIndex((p) => p.id === this.connectionProviderId);
    if (index < 0) return;
    const provider = config.providers[index]!;
    const result = await this.refreshProviderToken(provider);
    if (result.changed) {
      this.applyRefreshedProvider(index, result.provider, provider);
      this.teardownConnection();
      this.setState("connecting");
      this.beginConnect();
      return;
    }
    if (provider.adapter === "supabase") {
      // Reconnect to mint a fresh private-channel JWT.
      this.teardownConnection();
      this.setState("connecting");
      this.beginConnect();
      return;
    }
    if (provider.adapter === "websocket") {
      // No refresh available: close before expiry rather than reconnect with
      // an expired token.
      this.handleLost("token_expired", true);
    }
  }

  private teardownConnection(): void {
    if (this.reconnectTimer) {
      this.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.healthTimer) {
      this.clearIntervalFn(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.connection) {
      const providerId = this.connectionProviderId;
      this.reportSessionEnd(providerId);
      const previous = this.connection;
      this.connection = null;
      try {
        previous.close();
      } catch {
        // ignore
      }
    }
    this.connectionProviderId = null;
    this.connectionId = null;
    const pending = this.pendingAllocation;
    this.pendingAllocation = null;
    if (pending && !this.connection) {
      void this.releaseAllocation(pending.connectionId);
    }
  }

  /* ----------------------------- reporting ----------------------------- */

  private reportSession(
    provider: RealtimeClientProvider,
    active: boolean,
    allocation: PendingAllocation | null,
  ): void {
    if (!this.fetchImpl || !this.connectionId) return;
    if (provider.id.startsWith("env:")) return;
    const conversationId = providerConversationId(provider);
    this.metrics.attaches += 1;
    try {
      const promise = this.fetchImpl("/api/chatmesh/realtime/session", {
        method: active ? "POST" : "DELETE",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        body: JSON.stringify({
          providerId: provider.id,
          connectionId: this.connectionId,
          conversationId: conversationId ?? undefined,
          ...(allocation
            ? { grant: allocation.grant, allocationId: allocation.allocationId }
            : {}),
        }),
      });
      void promise
        .then((res) => {
          if (!res.ok) this.metrics.attachFailures += 1;
        })
        .catch(() => {
          this.metrics.attachFailures += 1;
        });
    } catch {
      this.metrics.attachFailures += 1;
    }
  }

  private reportSessionEnd(providerId: string | null): void {
    if (!this.fetchImpl || !this.connectionId || !providerId) return;
    this.metrics.detaches += 1;
    this.pendingSessionEnds.add(this.connectionId);
    void this.flushSessionEnds();
  }

  /**
   * Closes sessions that could not be released while the browser was offline.
   * Keeps active-lease accounting truthful after reconnect or provider switch.
   */
  private async flushSessionEnds(): Promise<void> {
    if (
      this.flushingSessionEnds ||
      !this.fetchImpl ||
      this.pendingSessionEnds.size === 0
    ) {
      return;
    }
    this.flushingSessionEnds = true;
    try {
      for (const connectionId of [...this.pendingSessionEnds]) {
        try {
          const res = await this.fetchImpl("/api/chatmesh/realtime/session", {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            credentials: "same-origin",
            keepalive: true,
            body: JSON.stringify({ connectionId }),
          });
          if (res.ok || res.status === 404) this.pendingSessionEnds.delete(connectionId);
        } catch {
          // Offline: retry on the next online event or health tick.
        }
      }
    } finally {
      this.flushingSessionEnds = false;
    }
  }

  /* --------------------------- external events --------------------------- */

  handleOnline(): void {
    void this.flushSessionEnds();
    if (this.destroyed || this.subscribers.size === 0) return;
    this.attempt = 0;
    if (this.authBlocked && this.refreshConfig) {
      void this.authRefreshAndRetry();
      return;
    }
    if (!this.connection) {
      if (this.reconnectTimer) {
        this.clearTimer(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.beginConnect();
    }
  }

  handleOffline(): void {
    // The underlying socket may stay half-open until heartbeat; close now and
    // never report "connected" while the browser says it is offline.
    if (this.connection) {
      this.teardownConnection();
      this.setState("polling");
    }
  }

  handleVisibility(visible: boolean): void {
    if (!visible || this.destroyed || this.subscribers.size === 0) return;
    if (!this.connection && !this.authBlocked) {
      if (this.reconnectTimer) {
        this.clearTimer(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.attempt = 0;
      this.beginConnect();
    } else if (this.connection && !this.connection.isAlive()) {
      this.handleLost("hidden_unhealthy", false);
    }
  }

  /** Explicit user/logout disconnect: close socket and stop all timers. */
  disconnect(): void {
    this.teardownConnection();
    if (this.idleTimer) {
      this.clearTimer(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.tabStartTimer) {
      this.clearTimer(this.tabStartTimer);
      this.tabStartTimer = null;
    }
    this.teardownTabs(true);
    this.subscribers.clear();
    this.setState("disabled");
    this.fingerprint = "";
    this.authBlocked = false;
  }

  /** Closes the connection but keeps the manager usable (page hide/logout). */
  destroy(): void {
    this.disconnect();
    this.destroyed = true;
    this.stateListeners.clear();
  }

  /** Exposed for tests/diagnostics. */
  snapshot(): {
    state: RealtimeStatus;
    listeners: number;
    acceptsProviderSwitch: boolean;
    isLeader: boolean;
    providerIndex: number;
    attempt: number;
    authBlocked: boolean;
  } {
    return {
      state: this.state,
      listeners: this.subscribers.size,
      acceptsProviderSwitch: true,
      isLeader: this.isLeader,
      providerIndex: this.providerIndex,
      attempt: this.attempt,
      authBlocked: this.authBlocked,
    };
  }
}

/* ------------------------- shared manager registry ------------------------- */

const globalForManagers = globalThis as unknown as {
  __cwmRealtimeManagers?: Map<string, RealtimeConnectionManager>;
};
function managers(): Map<string, RealtimeConnectionManager> {
  if (!globalForManagers.__cwmRealtimeManagers) {
    globalForManagers.__cwmRealtimeManagers = new Map();
  }
  return globalForManagers.__cwmRealtimeManagers;
}

export function getSharedManager(
  scopeKey: string,
  options: ManagerOptions = {},
): RealtimeConnectionManager {
  const map = managers();
  let manager = map.get(scopeKey);
  if (!manager) {
    manager = new RealtimeConnectionManager({ ...options, scopeKey });
    map.set(scopeKey, manager);
    while (map.size > 16) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.get(oldest)?.destroy();
      map.delete(oldest);
    }
  }
  return manager;
}

/** Closes every shared realtime connection (sign-out, account switch). */
export function disconnectAllRealtime(): void {
  for (const manager of managers().values()) {
    manager.disconnect();
  }
}

export function resetSharedManagers(): void {
  for (const manager of managers().values()) manager.destroy();
  managers().clear();
}
