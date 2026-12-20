/**
 * Realtime descriptor shapes shared by the server (bootstrap/config builder)
 * and the browser (unified realtime connection manager). No secrets here:
 * Ably descriptors carry a signed, short-lived TokenRequest; Supabase carries
 * the publishable key; the laptop gateway carries a signed short-lived token.
 */

export type RealtimeHintPayload = {
  v: 1;
  kind: "sync" | "call";
  conversationId?: string;
  seq?: number;
  at: string;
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
    }
  | {
      id: string;
      adapter: "websocket";
      url: string;
      token: string;
      channels: string[];
    };

export type RealtimeClientConfig = {
  enabled: boolean;
  mode: "realtime" | "polling";
  providers: RealtimeClientProvider[];
};
