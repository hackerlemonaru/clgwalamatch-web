import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import { env } from "@/lib/env";

/**
 * Calling providers.
 *
 * The owner has more than one LiveKit project. A free project has a monthly
 * participant-minute ceiling, and a key can be revoked or a project paused, so
 * a call must not depend on one host: every complete LIVEKIT_* triple in the
 * environment is a candidate, tried in order, and the first one that actually
 * answers the API gets the call.
 *
 * "Answers the API" is a real request (RoomService listRooms), not a guess from
 * the env being present: an exhausted or revoked project returns 401/403 here
 * long before a browser tries to connect. The result is cached for a minute so
 * a busy chat does not re-probe on every invite, and a failure is cached too,
 * so a dead project is skipped quickly instead of costing every caller a
 * timeout.
 */

export type CallProvider = {
  id: string;
  url: string;
  /** https twin of the wss URL, for the REST probe. */
  httpUrl: string;
  key: string;
  secret: string;
};

const PROBE_TIMEOUT_MS = 3500;
const HEALTH_TTL_MS = 60_000;

const health = new Map<string, { ok: boolean; at: number }>();

/** Every configured project, in the order the env lists them. */
export function callProviders(): CallProvider[] {
  const e = env();
  const raw: { id: string; url?: string; key?: string; secret?: string }[] = [
    {
      id: "livekit",
      url: e.LIVEKIT_URL,
      key: e.LIVEKIT_API_KEY,
      secret: e.LIVEKIT_API_SECRET,
    },
    {
      id: "livekit-2",
      url: e.LIVEKIT_URL_2,
      key: e.LIVEKIT_API_KEY_2,
      secret: e.LIVEKIT_API_SECRET_2,
    },
    {
      id: "livekit-3",
      url: e.LIVEKIT_URL_3,
      key: e.LIVEKIT_API_KEY_3,
      secret: e.LIVEKIT_API_SECRET_3,
    },
  ];

  return raw
    .filter((entry): entry is Required<typeof entry> =>
      Boolean(entry.url && entry.key && entry.secret),
    )
    .map((entry) => ({
      id: entry.id,
      url: entry.url.replace(/^http/, "ws").replace(/\/$/, ""),
      httpUrl: entry.url.replace(/^ws/, "http").replace(/\/$/, ""),
      key: entry.key,
      secret: entry.secret,
    }));
}

export function callsConfigured(): boolean {
  return callProviders().length > 0;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("provider probe timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** True when this project accepts our credentials right now. Cached. */
export async function providerHealthy(
  provider: CallProvider,
  force = false,
): Promise<boolean> {
  const cached = health.get(provider.id);
  if (!force && cached && Date.now() - cached.at < HEALTH_TTL_MS) return cached.ok;

  let ok = false;
  try {
    const client = new RoomServiceClient(provider.httpUrl, provider.key, provider.secret);
    // Any authenticated read works. listRooms is the cheapest that also proves
    // the project is serving, not merely that the signature parses.
    await withTimeout(client.listRooms(), PROBE_TIMEOUT_MS);
    ok = true;
  } catch {
    ok = false;
  }

  health.set(provider.id, { ok, at: Date.now() });
  return ok;
}

/** Server-side view for diagnostics: which projects answer, without secrets. */
export async function providerReport(): Promise<
  { id: string; url: string; ok: boolean }[]
> {
  const list = callProviders();
  return Promise.all(
    list.map(async (provider) => ({
      id: provider.id,
      url: provider.httpUrl,
      ok: await providerHealthy(provider, true),
    })),
  );
}

/**
 * The project to use for a call. `avoid` is the one that just failed on the
 * client; it is tried last so a retry actually lands somewhere else. `force`
 * re-probes instead of trusting the 60s cache, which is what a brand-new ring
 * wants: a project that died seconds ago must not receive it. Returns null when
 * nothing is configured or every project is down — the UI then says calls are
 * unavailable instead of handing out a token that cannot connect.
 */
export async function pickProvider(
  avoid?: string | null,
  force = false,
): Promise<CallProvider | null> {
  const list = callProviders();
  if (list.length === 0) return null;

  const ordered = avoid
    ? [...list.filter((p) => p.id !== avoid), ...list.filter((p) => p.id === avoid)]
    : list;

  for (const provider of ordered) {
    if (await providerHealthy(provider, force)) return provider;
  }
  return null;
}

/** A join token for one person in one room. */
export async function roomToken(
  provider: CallProvider,
  room: string,
  identity: string,
  name: string,
): Promise<string> {
  const token = new AccessToken(provider.key, provider.secret, {
    identity,
    name,
    ttl: "2h",
  });
  token.addGrant({
    room,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });
  return token.toJwt();
}

/** LiveKit room names are opaque; the match id keeps them unique and readable. */
export function roomFor(matchId: string): string {
  return `match_${matchId.replace(/-/g, "")}`;
}
