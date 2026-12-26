/**
 * Live realtime roundtrip verification against the configured providers:
 * publish a content-free hint via the server publisher and receive it on a
 * real SDK client authenticated with the same scoped tokens the browser gets.
 *
 *   pnpm tsx scripts/chatmesh/verify-realtime.ts
 *
 * Prints only status/latency, never keys or tokens.
 */
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { conversationChannel } from "@/lib/chatmesh/realtime/channels";
import {
  buildAblyTokenRequest,
  buildSupabaseRealtimeJwt,
} from "@/lib/chatmesh/realtime/token";
import { AblyPublisher, SupabasePublisher } from "@/lib/chatmesh/realtime/adapters";
import {
  buildRealtimeClientConfig,
  resetRealtimeConfigCache,
} from "@/lib/chatmesh/realtime/select";

type Result = { provider: string; ok: boolean; latencyMs: number | null; detail: string };

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}_timeout`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function samePayload(actual: unknown, expected: unknown): boolean {
  if (stable(actual) === stable(expected)) return true;
  if (typeof actual === "string") {
    try {
      return stable(JSON.parse(actual)) === stable(expected);
    } catch {
      return false;
    }
  }
  return false;
}

async function verifyAbly(label: string, apiKey: string): Promise<Result> {
  const started = Date.now();
  const channelName = conversationChannel(`verify-${label}-${crypto.randomUUID()}`);
  const hint = { v: 1, kind: "sync", seq: 1, at: new Date().toISOString() };
  const holder: { client: { close: () => void } | null } = { client: null };
  try {
    const { createClient } = await import("@ably/pubsub-device");
    const capability = { [channelName]: ["subscribe"] };
    let messageResolve: (value: unknown) => void = () => {};
    let messageReject: (reason: Error) => void = () => {};
    const received = new Promise<unknown>((resolve, reject) => {
      messageResolve = resolve;
      messageReject = reject;
    });
    const client = createClient({
      clientId: "user:verify-script",
      // A fresh TokenRequest (new nonce) on every auth attempt.
      authCallback: (
        _params: unknown,
        callback: (error: Error | null, tokenRequest?: unknown) => void,
      ) => {
        try {
          callback(
            null,
            buildAblyTokenRequest({
              apiKey,
              capability,
              clientId: "user:verify-script",
              ttlMs: 10 * 60 * 1000,
            }),
          );
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
    } as never);
    holder.client = client as unknown as { close: () => void };
    await withTimeout(client.connection.once("connected"), 12_000, "ably_connect");
    const channel = client.channels.get(channelName);
    await withTimeout(
      channel.subscribe("hint", (message: { data?: unknown }) => {
        messageResolve(message.data);
      }),
      12_000,
      "ably_subscribe",
    );
    const publisher = new AblyPublisher(apiKey, label);
    await publisher.publish(channelName, "hint", hint);
    const payload = await withTimeout(received, 10_000, "ably_message").catch((error) => {
      messageReject(error as Error);
      throw error;
    });
    const ok = samePayload(payload, hint);
    return {
      provider: `ably:${label}`,
      ok,
      latencyMs: Date.now() - started,
      detail: ok
        ? "published + delivered through scoped TokenRequest"
        : `payload mismatch: ${JSON.stringify(payload).slice(0, 160)}`,
    };
  } catch (error) {
    return {
      provider: `ably:${label}`,
      ok: false,
      latencyMs: Date.now() - started,
      detail: error instanceof Error ? error.message.slice(0, 200) : String(error),
    };
  } finally {
    try {
      holder.client?.close();
    } catch {
      // ignore
    }
  }
}

async function verifySupabase(label = "primary", suffix = ""): Promise<Result> {
  const started = Date.now();
  const url = process.env[`CHAT_SUPABASE_URL${suffix}`];
  const anon = process.env[`CHAT_SUPABASE_ANON_KEY${suffix}`];
  const secret =
    process.env[`CHAT_SUPABASE_SERVICE_ROLE_KEY${suffix}`] ??
    process.env[`CHAT_SUPABASE_LEGACY_SERVICE_ROLE_KEY${suffix}`];
  if (!url || !anon || !secret) {
    return {
      provider: `supabase:${label}`,
      ok: false,
      latencyMs: null,
      detail: "missing env",
    };
  }
  const channelName = conversationChannel(
    `verify-supabase-${label}-${crypto.randomUUID()}`,
  );
  const privateMode = label === "project_3";
  const hint = { v: 1, kind: "sync", seq: 1, at: new Date().toISOString() };
  const holder: { client: { realtime: { disconnect: () => void } } | null } = {
    client: null,
  };
  try {
    const { createClient } = await import("@supabase/supabase-js");
    const supabase = createClient(url, anon, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      realtime: { params: { eventsPerSecond: 10 } },
    });
    holder.client = supabase as unknown as { realtime: { disconnect: () => void } };
    if (privateMode) {
      const privateJwk = process.env.CHAT_SUPABASE_JWT_PRIVATE_JWK;
      const kid = process.env.CHAT_SUPABASE_JWT_KID;
      if (!privateJwk || !kid) {
        return {
          provider: `supabase:${label}`,
          ok: false,
          latencyMs: null,
          detail: "missing private JWT env",
        };
      }
      const jwt = buildSupabaseRealtimeJwt({
        userId: `verify-${label}`,
        channels: [channelName],
        privateJwk,
        kid,
        issuer: process.env.CHAT_SUPABASE_JWT_ISSUER,
      });
      await supabase.realtime.setAuth(jwt);
    }
    let onPayload: (payload: unknown) => void = () => {};
    const received = new Promise<unknown>((resolve) => {
      onPayload = resolve;
    });
    const statuses: string[] = [];
    const subscribed = new Promise<void>((resolve, reject) => {
      const channel = supabase
        .channel(channelName, {
          config: {
            broadcast: { self: false },
            ...(privateMode ? { private: true } : {}),
          },
        })
        .on("broadcast", { event: "hint" }, (message: { payload?: unknown }) => {
          onPayload(message.payload);
        });
      channel.subscribe((status: string) => {
        statuses.push(status);
        if (status === "SUBSCRIBED") resolve();
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          reject(new Error(`supabase_channel_${status.toLowerCase()}`));
        }
      });
    });
    await withTimeout(subscribed, 12_000, "supabase_subscribe");
    const publisher = new SupabasePublisher(url, secret);
    await publisher.publish(
      channelName,
      "hint",
      hint,
      privateMode ? `verify-${crypto.randomUUID()}` : undefined,
    );
    const payload = await withTimeout(received, 10_000, "supabase_message");
    const ok = samePayload(payload, hint);
    return {
      provider: `supabase:${label}`,
      ok,
      latencyMs: Date.now() - started,
      detail: ok
        ? privateMode
          ? "published + delivered via private Broadcast REST + ES256 scoped JWT subscribe"
          : "published + delivered via Broadcast REST + anon SDK subscribe"
        : `payload mismatch: ${JSON.stringify(payload).slice(0, 160)}`,
    };
  } catch (error) {
    return {
      provider: `supabase:${label}`,
      ok: false,
      latencyMs: Date.now() - started,
      detail: error instanceof Error ? error.message.slice(0, 200) : String(error),
    };
  } finally {
    try {
      holder.client?.realtime.disconnect();
    } catch {
      // ignore
    }
  }
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation: "verify-realtime",
  });
  const results: Result[] = [];

  const key1 = process.env.CHAT_ABLY_API_KEY;
  const key2 = process.env.CHAT_ABLY_API_KEY_2;
  if (key1) results.push(await verifyAbly("app1", key1));
  if (key2) results.push(await verifyAbly("app2", key2));
  results.push(await verifySupabase("primary", ""));
  for (const suffix of ["_2", "_3", "_3B"]) {
    if (process.env[`CHAT_SUPABASE_URL${suffix}`]) {
      results.push(await verifySupabase(`project${suffix}`, suffix));
    }
  }

  // Also verify the dynamic registry selection returns working providers.
  resetRealtimeConfigCache();
  try {
    const config = await buildRealtimeClientConfig({ userId: "verify-script-user" });
    results.push({
      provider: "registry-selection",
      ok: config.enabled && config.providers.length > 0,
      latencyMs: null,
      detail: `${config.mode}: ${config.providers
        .map((provider) => `${provider.adapter}:${provider.id.slice(0, 8)}`)
        .join(", ")}`,
    });
  } catch (error) {
    results.push({
      provider: "registry-selection",
      ok: false,
      latencyMs: null,
      detail: error instanceof Error ? error.message.slice(0, 200) : String(error),
    });
  }

  console.log(JSON.stringify(results, null, 2));
  process.exit(results.some((result) => !result.ok) ? 1 : 0);
}

main().catch((error) => {
  console.error(
    "verify-realtime failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
