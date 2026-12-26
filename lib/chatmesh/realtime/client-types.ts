/**
 * Realtime descriptor shapes shared by the server (bootstrap/config builder)
 * and the browser (centralized realtime connection manager). No secrets here:
 * Ably descriptors carry an auth URL; Supabase carries the publishable key and
 * a private-channel token URL; the laptop gateway carries a signed short-lived
 * token with an audience and refresh URL.
 */

export type RealtimeHintPayload = {
  v: 1;
  kind: "sync" | "call" | "typing";
  conversationId?: string;
  seq?: number;
  at: string;
  /** Idempotency key for at-least-once external delivery. */
  idempotencyKey?: string;
};

export type RealtimeClientProvider =
  | {
      id: string;
      adapter: "ably";
      appId: string;
      channels: string[];
      clientId: string;
      /** Same-origin endpoint that mints a fresh signed TokenRequest. */
      authUrl: string;
    }
  | {
      id: string;
      adapter: "supabase";
      url: string;
      anonKey: string;
      channels: string[];
      /** Private channels only; never public broadcast for private chat. */
      private: true;
      /** Same-origin endpoint that mints a short-lived scoped Supabase JWT. */
      tokenUrl: string;
    }
  | {
      id: string;
      adapter: "websocket";
      url: string;
      token: string;
      channels: string[];
      audience?: string;
      refreshUrl?: string;
    };

export type RealtimeClientConfig = {
  enabled: boolean;
  mode: "realtime" | "polling";
  providers: RealtimeClientProvider[];
  /** Stable per-user scope for shared connection and tab coordination. */
  scopeKey?: string;
};
