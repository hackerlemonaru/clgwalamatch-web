import { buildAblyTokenRequest } from "./token";

/**
 * Server-side realtime publishers. A hint carries only "sync now" or "call
 * now" metadata, never message content. The canonical log in Postgres remains
 * the source of truth; clients replay missed events through /api/chatmesh/sync.
 */
export type HintPublisher = {
  name: string;
  /** `idempotencyKey` is stable across retries; delivery is at-least-once. */
  publish(
    channel: string,
    event: string,
    payload: unknown,
    idempotencyKey?: string,
  ): Promise<void>;
};

const TIMEOUT_MS = 8000;
const MAX_CACHED_TOKENS = 256;

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/**
 * Ably REST publisher. Publishing with a bare API key is refused on channels
 * that require an identified client (error 40161), so the server exchanges a
 * signed TokenRequest (clientId "chatmesh-server", publish-only capability for
 * exactly one channel) for a short-lived token and caches it per channel.
 *
 * The cache is bounded: expired entries are pruned and the least recently used
 * entry is evicted beyond MAX_CACHED_TOKENS, so a large channel count cannot
 * grow memory without bound.
 */
export class AblyPublisher implements HintPublisher {
  readonly name: string;
  private readonly apiKey: string;
  private readonly tokens = new Map<string, { value: string; expiresAt: number }>();

  constructor(apiKey: string, label: string) {
    this.apiKey = apiKey;
    this.name = `ably:${label}`;
  }

  private prune(now: number): void {
    for (const [channel, entry] of this.tokens) {
      if (entry.expiresAt <= now + 30_000) this.tokens.delete(channel);
    }
    while (this.tokens.size > MAX_CACHED_TOKENS) {
      const oldest = this.tokens.keys().next().value;
      if (oldest === undefined) break;
      this.tokens.delete(oldest);
    }
  }

  private async tokenFor(channel: string): Promise<string> {
    const now = Date.now();
    const cached = this.tokens.get(channel);
    if (cached && cached.expiresAt > now + 60_000) {
      // Refresh LRU order.
      this.tokens.delete(channel);
      this.tokens.set(channel, cached);
      return cached.value;
    }

    const request = buildAblyTokenRequest({
      apiKey: this.apiKey,
      capability: { [channel]: ["publish"] },
      clientId: "chatmesh-server",
      ttlMs: 60 * 60 * 1000,
    });
    const response = await postJson(
      `https://rest.ably.io/keys/${encodeURIComponent(request.keyName)}/requestToken`,
      {},
      request,
    );
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`ably_token_${response.status}`);
    }
    const data = (await response.json()) as { token?: string; expires?: number };
    if (!data.token) throw new Error("ably_token_missing");
    const expiresAt =
      typeof data.expires === "number" ? data.expires : Date.now() + 50 * 60_000;
    this.tokens.set(channel, { value: data.token, expiresAt });
    this.prune(now);
    return data.token;
  }

  async publish(
    channel: string,
    event: string,
    payload: unknown,
    idempotencyKey?: string,
  ): Promise<void> {
    const token = await this.tokenFor(channel);
    const response = await postJson(
      `https://rest.ably.io/channels/${encodeURIComponent(channel)}/messages`,
      { authorization: `Bearer ${token}` },
      {
        name: event,
        data: payload,
        ...(idempotencyKey ? { id: `cwm-${idempotencyKey.slice(0, 180)}` } : {}),
      },
    );
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`ably_publish_${response.status}`);
    }
  }

  /** Test/diagnostic helper: current bounded cache size. */
  cachedTokenCount(): number {
    return this.tokens.size;
  }
}

/** Supabase Realtime Broadcast REST publisher (opaque HMAC-named channels). */
export class SupabasePublisher implements HintPublisher {
  readonly name: string;
  private readonly url: string;
  private readonly key: string;

  constructor(url: string, key: string, label = "realtime") {
    this.url = url.replace(/\/$/, "");
    this.key = key;
    this.name = `supabase:${label}`;
  }

  async publish(
    channel: string,
    event: string,
    payload: unknown,
    idempotencyKey?: string,
  ): Promise<void> {
    const response = await postJson(
      `${this.url}/realtime/v1/api/broadcast`,
      { apikey: this.key, authorization: `Bearer ${this.key}` },
      {
        messages: [
          {
            topic: channel,
            event,
            payload,
            ...(idempotencyKey ? { private: true, idempotency_key: idempotencyKey } : {}),
          },
        ],
      },
    );
    if (!response.ok && response.status !== 202) {
      throw new Error(`supabase_publish_${response.status}`);
    }
  }
}

/** Laptop gateway publisher: POST /publish on the native WebSocket gateway. */
export class WebSocketPublisher implements HintPublisher {
  readonly name: string;
  private readonly base: string;
  private readonly nodeSecret: string;

  constructor(endpoint: string, nodeSecret: string, label = "laptop-gateway") {
    this.base = endpoint
      .replace(/\/$/, "")
      .replace(/^wss:/, "https:")
      .replace(/^ws:/, "http:");
    this.nodeSecret = nodeSecret;
    this.name = label;
  }

  async publish(
    channel: string,
    event: string,
    payload: unknown,
    idempotencyKey?: string,
  ): Promise<void> {
    const response = await postJson(
      `${this.base}/publish`,
      { authorization: `Bearer ${this.nodeSecret}` },
      { channel, event, payload, ...(idempotencyKey ? { idempotencyKey } : {}) },
    );
    if (!response.ok) throw new Error(`ws_gateway_publish_${response.status}`);
  }
}

export type PublisherNode = {
  kind: string;
  name: string;
  secretRef: string | null;
  endpoint: string | null;
  config: Record<string, unknown>;
};

/**
 * Resolves a credential strictly for the named node. A node with a secretRef
 * must use exactly that variable: never fall back to another account's key.
 */
export function nodeCredential(ref: unknown): string | null {
  if (typeof ref !== "string" || ref.length === 0) return null;
  const value = process.env[ref];
  return value && value.length > 0 ? value : null;
}

/** Builds a publisher for a registry node, or null when it is not a supported realtime kind. */
export function publisherForNode(node: PublisherNode): HintPublisher | null {
  try {
    if (node.kind === "ably") {
      const apiKey = node.secretRef
        ? nodeCredential(node.secretRef)
        : (process.env.CHAT_ABLY_API_KEY ?? null);
      if (!apiKey) return null;
      return new AblyPublisher(apiKey, node.name);
    }
    if (node.kind === "supabase") {
      const url =
        (typeof node.config.url === "string" && node.config.url) ||
        process.env.CHAT_SUPABASE_URL ||
        null;
      const keyEnv =
        typeof node.config.keyEnv === "string"
          ? node.config.keyEnv
          : typeof node.config.serviceRoleKeyEnv === "string"
            ? node.config.serviceRoleKeyEnv
            : "CHAT_SUPABASE_SERVICE_ROLE_KEY";
      const key = nodeCredential(keyEnv);
      if (!url || !key) return null;
      return new SupabasePublisher(url, key, node.name.replace(/^supabase-/, ""));
    }
    if (
      node.kind === "laptop-gateway" ||
      node.kind === "websocket" ||
      node.kind === "laptop-ws"
    ) {
      const endpoint =
        (typeof node.config.publishUrl === "string" && node.config.publishUrl) ||
        node.endpoint ||
        process.env.CHAT_LAPTOP_GATEWAY_URL ||
        null;
      const nodeSecret = node.secretRef
        ? nodeCredential(node.secretRef)
        : (process.env.CHATMESH_LAPTOP_NODE_SECRET ?? null);
      if (!endpoint || !nodeSecret) return null;
      return new WebSocketPublisher(endpoint, nodeSecret, "laptop-gateway");
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Fallback publishers from the environment, used only when the registry table
 * is completely empty (fresh environment before seeding). Once registry rows
 * exist, the registry is authoritative: drained/quarantined nodes get no work.
 */
export function envPublishers(): HintPublisher[] {
  const publishers: HintPublisher[] = [];
  const ably1 = process.env.CHAT_ABLY_API_KEY;
  const ably2 = process.env.CHAT_ABLY_API_KEY_2;
  if (ably1) publishers.push(new AblyPublisher(ably1, "env-1"));
  if (ably2) publishers.push(new AblyPublisher(ably2, "env-2"));
  const supaUrl = process.env.CHAT_SUPABASE_URL;
  const supaKey = process.env.CHAT_SUPABASE_SERVICE_ROLE_KEY;
  if (supaUrl && supaKey) publishers.push(new SupabasePublisher(supaUrl, supaKey));
  const laptopUrl = process.env.CHAT_LAPTOP_GATEWAY_URL;
  const laptopSecret = process.env.CHATMESH_LAPTOP_NODE_SECRET;
  if (laptopUrl && laptopSecret) {
    publishers.push(new WebSocketPublisher(laptopUrl, laptopSecret));
  }
  return publishers;
}
