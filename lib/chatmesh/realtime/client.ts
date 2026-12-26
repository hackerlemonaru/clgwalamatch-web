"use client";

import { useEffect, useRef, useState } from "react";
import type { RealtimeClientConfig } from "./client-types";
import {
  disconnectAllRealtime,
  getSharedManager,
  type RealtimeConnectionManager,
  type RealtimeStatus,
  type RealtimeSubscription,
} from "./connection-manager";

/**
 * Unified realtime hook backed by the centralized connection manager.
 *
 * Thread, ringer and any future feature subscribe through this hook; they all
 * share ONE underlying provider connection per user per tab (and one per
 * browser across tabs through BroadcastChannel leader election). The returned
 * status reflects the true transport state and never reports "connected" after
 * the socket was lost.
 */
export type { RealtimeStatus };

function conversationFromConfig(
  config: RealtimeClientConfig | null | undefined,
): string | null {
  for (const provider of config?.providers ?? []) {
    const raw =
      provider.adapter === "ably"
        ? provider.authUrl
        : provider.adapter === "supabase"
          ? provider.tokenUrl
          : (provider.refreshUrl ?? "");
    if (!raw) continue;
    try {
      const url = new URL(raw, "http://localhost");
      const conversation = url.searchParams.get("conversation");
      if (conversation) return conversation;
    } catch {
      // ignore malformed provider URL
    }
  }
  return null;
}

async function fetchFreshConfig(
  config: RealtimeClientConfig | null | undefined,
): Promise<RealtimeClientConfig | null> {
  if (typeof fetch === "undefined") return null;
  const conversation = conversationFromConfig(config);
  const url = conversation
    ? `/api/chatmesh/bootstrap?conversation=${encodeURIComponent(conversation)}`
    : "/api/chatmesh/bootstrap";
  try {
    const res = await fetch(url, { cache: "no-store", credentials: "same-origin" });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      ok?: boolean;
      data?: { realtime?: RealtimeClientConfig };
    };
    return body.ok && body.data?.realtime ? body.data.realtime : null;
  } catch {
    return null;
  }
}

/**
 * Subscribes to realtime hints through the shared manager. Callers keep their
 * slow safety polling whenever the status is not "connected".
 */
export function useRealtimeHint(
  config: RealtimeClientConfig | null | undefined,
  onHint: (payload: unknown) => void,
): RealtimeStatus {
  const callbackRef = useRef(onHint);
  callbackRef.current = onHint;
  const configRef = useRef(config);
  configRef.current = config;
  const subscriptionRef = useRef<RealtimeSubscription | null>(null);
  const scopeKey =
    config?.scopeKey ??
    config?.providers.find((provider) => provider.adapter === "ably")?.clientId ??
    "default";
  const [status, setStatus] = useState<RealtimeStatus>(
    config?.enabled ? "connecting" : "disabled",
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    let manager: RealtimeConnectionManager;
    try {
      manager = getSharedManager(scopeKey, {
        refreshConfig: () => fetchFreshConfig(configRef.current),
      });
    } catch {
      return;
    }
    const unsubscribeState = manager.onStateChange((next) => setStatus(next));
    setStatus(manager.getState());
    const subscription = manager.subscribe(configRef.current, (payload) =>
      callbackRef.current(payload),
    );
    subscriptionRef.current = subscription;

    const onOnline = () => manager.handleOnline();
    const onOffline = () => manager.handleOffline();
    const onVisibility = () =>
      manager.handleVisibility(document.visibilityState === "visible");
    const onPageHide = () => manager.handleOffline();
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
      if (subscriptionRef.current === subscription) subscriptionRef.current = null;
      unsubscribeState();
      subscription();
    };
  }, [scopeKey]);

  // Config change (new token, provider list, channels) updates this
  // subscription; the manager fingerprint detects real changes and only
  // reconnects when needed.
  useEffect(() => {
    try {
      subscriptionRef.current?.updateConfig(config);
    } catch {
      // ignore
    }
  }, [config]);

  return status;
}

/** Explicit disconnect for logout/account switching. */
export function disconnectRealtime(): void {
  disconnectAllRealtime();
}
