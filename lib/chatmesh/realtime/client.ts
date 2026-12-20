"use client";

import { useEffect, useRef, useState } from "react";
import type { RealtimeClientConfig, RealtimeClientProvider } from "./client-types";

/**
 * Unified realtime connection manager.
 *
 * One hook handles every provider adapter: Ably (signed TokenRequest),
 * Supabase Realtime Broadcast (publishable key + opaque channel names), and the
 * laptop gateway (native WebSocket + short-lived HMAC token). Providers are
 * tried in the dynamic order computed by the server; a failed provider falls
 * over to the next one. Hints only trigger a canonical sync call, so a dropped
 * or spoofed hint can never corrupt history.
 */

export type RealtimeStatus = "disabled" | "connecting" | "connected" | "polling";

type ConnectionHandle = { close: () => void };
type HintHandler = (payload: unknown) => void;

async function connectAbly(
  provider: Extract<RealtimeClientProvider, { adapter: "ably" }>,
  onHint: HintHandler,
): Promise<ConnectionHandle | null> {
  // @ably/pubsub-device 3.x is required by Ably accounts on MAU pricing.
  const { createClient } = await import("@ably/pubsub-device");
  if (provider.channels.length === 0) return null;
  const authUrl = new URL(provider.authUrl, window.location.origin).toString();
  const client = createClient({
    clientId: provider.clientId,
    authUrl,
    authMethod: "GET",
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      client.close();
    } catch {
      // already closed
    }
  };
  try {
    const ready = (async () => {
      await client.connection.once("connected");
      await Promise.all(
        provider.channels.map(async (name) => {
          const channel = client.channels.get(name);
          await channel.subscribe("hint", (message: { data?: unknown }) => {
            if (message && typeof message.data !== "undefined") onHint(message.data);
          });
        }),
      );
    })();
    const ok = await Promise.race([
      ready.then(() => true),
      new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), 9000)),
    ]);
    if (!ok) {
      close();
      return null;
    }
    return { close };
  } catch {
    close();
    return null;
  }
}

async function connectSupabase(
  provider: Extract<RealtimeClientProvider, { adapter: "supabase" }>,
  onHint: HintHandler,
): Promise<ConnectionHandle | null> {
  const { createClient } = await import("@supabase/supabase-js");
  const client = createClient(provider.url, provider.anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    realtime: { params: { eventsPerSecond: 10 } },
  });

  return new Promise((resolve) => {
    let settled = false;
    const channels: ReturnType<typeof client.channel>[] = [];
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
    const finish = (handle: ConnectionHandle | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (!handle) cleanup();
      resolve(handle);
    };
    const timer = window.setTimeout(() => finish(null), 9000);

    if (provider.channels.length === 0) {
      finish(null);
      return;
    }

    let subscribed = 0;
    for (const name of provider.channels) {
      const channel = client
        .channel(name, { config: { broadcast: { self: false } } })
        .on("broadcast", { event: "hint" }, (message: { payload?: unknown }) => {
          if (message && typeof message.payload !== "undefined") onHint(message.payload);
        });
      channels.push(channel);
      channel.subscribe((status: string) => {
        if (status === "SUBSCRIBED") {
          subscribed += 1;
          if (subscribed === provider.channels.length) {
            finish({ close: cleanup });
          }
        } else if (
          status === "CHANNEL_ERROR" ||
          status === "TIMED_OUT" ||
          status === "CLOSED"
        ) {
          finish(null);
        }
      });
    }
  });
}

function connectWebSocket(
  provider: Extract<RealtimeClientProvider, { adapter: "websocket" }>,
  onHint: HintHandler,
): Promise<ConnectionHandle | null> {
  return new Promise((resolve) => {
    let settled = false;
    let closedByUser = false;
    let socket: WebSocket | null = null;
    let retries = 0;
    let retryTimer: number | null = null;
    let pingTimer: number | null = null;

    const stopTimers = () => {
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      retryTimer = null;
      pingTimer = null;
    };
    const teardown = () => {
      closedByUser = true;
      stopTimers();
      try {
        socket?.close();
      } catch {
        // ignore
      }
    };
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        teardown();
        resolve(null);
      }
    }, 9000);

    const open = () => {
      if (closedByUser) return;
      socket = new WebSocket(provider.url);
      socket.onopen = () => {
        socket?.send(
          JSON.stringify({
            type: "auth",
            token: provider.token,
            channels: provider.channels,
          }),
        );
      };
      socket.onmessage = (event) => {
        let message: { type?: string; event?: string; payload?: unknown };
        try {
          message = JSON.parse(String(event.data)) as typeof message;
        } catch {
          return;
        }
        if (message.type === "auth.ok") {
          const first = !settled;
          settled = true;
          window.clearTimeout(timer);
          retries = 0;
          if (pingTimer !== null) window.clearInterval(pingTimer);
          pingTimer = window.setInterval(() => {
            try {
              socket?.send(JSON.stringify({ type: "ping" }));
            } catch {
              // reconnect timer handles this
            }
          }, 25_000);
          if (first) resolve({ close: teardown });
          return;
        }
        if (message.type === "event" && message.event === "hint") {
          onHint(message.payload);
        }
      };
      socket.onerror = () => {
        try {
          socket?.close();
        } catch {
          // ignore
        }
      };
      socket.onclose = () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (closedByUser) return;
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          resolve(null);
          return;
        }
        retries = Math.min(5, retries + 1);
        retryTimer = window.setTimeout(open, 1000 * 2 ** retries);
      };
    };

    open();
  });
}

async function connectProvider(
  provider: RealtimeClientProvider,
  onHint: HintHandler,
): Promise<ConnectionHandle | null> {
  try {
    if (provider.adapter === "ably") return await connectAbly(provider, onHint);
    if (provider.adapter === "supabase") return await connectSupabase(provider, onHint);
    return await connectWebSocket(provider, onHint);
  } catch {
    return null;
  }
}

/**
 * Connects to the first provider that succeeds. When every provider fails (or
 * none is configured) the status becomes "polling" / "disabled" and callers
 * keep their slow safety polling.
 */
export function useRealtimeHint(
  config: RealtimeClientConfig | null | undefined,
  onHint: HintHandler,
): RealtimeStatus {
  const callbackRef = useRef(onHint);
  callbackRef.current = onHint;
  const configRef = useRef(config);
  configRef.current = config;

  const signature = config?.enabled
    ? config.providers.map((provider) => `${provider.adapter}:${provider.id}`).join("|")
    : "off";
  const [status, setStatus] = useState<RealtimeStatus>(
    config?.enabled ? "connecting" : "disabled",
  );

  useEffect(() => {
    const current = configRef.current;
    if (!current?.enabled || current.providers.length === 0) {
      setStatus("disabled");
      return;
    }

    let cancelled = false;
    let handle: ConnectionHandle | null = null;
    setStatus("connecting");

    void (async () => {
      for (const provider of current.providers) {
        if (cancelled) return;
        const connected = await connectProvider(provider, (payload) =>
          callbackRef.current(payload),
        );
        if (cancelled) {
          connected?.close();
          return;
        }
        if (connected) {
          handle = connected;
          setStatus("connected");
          return;
        }
      }
      if (!cancelled) setStatus("polling");
    })();

    return () => {
      cancelled = true;
      handle?.close();
    };
  }, [signature]);

  return status;
}
