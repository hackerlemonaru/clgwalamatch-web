/**
 * Registers verified ChatMesh provider instances in the dynamic registry.
 *
 * Idempotent: existing (kind, name) rows are left untouched, so a node an
 * operator drained, disabled or replaced is never silently re-enabled.
 *
 * Usage:
 *   DATABASE_URL=postgres://... pnpm tsx scripts/chatmesh/register-providers.ts
 */
import { and, eq } from "drizzle-orm";
import { loadChatmeshEnv } from "./env";

loadChatmeshEnv();

import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { registerNode, transitionNode } from "@/lib/chatmesh/registry";
import type { NodeRole } from "@/lib/chatmesh/registry";

type Definition = {
  kind: string;
  name: string;
  roles: NodeRole[];
  quotaScope: string;
  endpoint: string | null;
  secretRef: string | null;
  region: string | null;
  priority: number;
  config: Record<string, unknown>;
  /** When true the node is owner-approved and moved new -> verifying -> healthy. */
  activate: boolean;
};

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is required (override it explicitly for local staging)",
    );
  }
  const e = process.env;
  const definitions: Definition[] = [
    {
      kind: "neon",
      name: "neon-clgwalamatch-dev",
      roles: ["core", "chat-store"],
      quotaScope: `neon:${e.CHAT_NEON_PROJECT_ID}`,
      endpoint: "https://console.neon.tech",
      secretRef: "CHAT_NEON_API_KEY",
      region: "aws-ap-southeast-1",
      priority: 90,
      config: {
        provider: "neon",
        orgId: e.CHAT_NEON_ORG_ID,
        projectId: e.CHAT_NEON_PROJECT_ID,
        projectName: "clgwalamatch-dev",
        plan: "free",
        apiBase: "https://console.neon.tech/api/v2",
        freeLimits: { compute_hours_month: 100, storage_gb: 0.5 },
        note: "Verified free-plan project. Production DATABASE_URL is untouched.",
      },
      activate: true,
    },
    {
      kind: "supabase",
      name: "supabase-clgwalamatch-realtime",
      roles: ["realtime", "chat-store"],
      quotaScope: `supabase:${e.CHAT_SUPABASE_PROJECT_REF}`,
      endpoint: e.CHAT_SUPABASE_URL ?? null,
      secretRef: "CHAT_SUPABASE_SERVICE_ROLE_KEY",
      region: "ap-northeast-2",
      priority: 100,
      config: {
        provider: "supabase",
        projectRef: e.CHAT_SUPABASE_PROJECT_REF,
        projectName: "clgwalamatch",
        url: e.CHAT_SUPABASE_URL,
        keyEnv: "CHAT_SUPABASE_SERVICE_ROLE_KEY",
        anonKeyEnv: "CHAT_SUPABASE_ANON_KEY",
        managementKeyEnv: "CHAT_SUPABASE_MANAGEMENT_KEY",
        plan: "free",
        freeLimits: {
          realtime_messages_month: 2_000_000,
          concurrent_connections: 200,
          database_storage_gb: 0.5,
        },
        note: "Realtime Broadcast adapter; public channels use HMAC-derived names.",
      },
      activate: true,
    },
    {
      kind: "ably",
      name: "ably-clgwalamatch-1",
      roles: ["realtime"],
      quotaScope: `ably:${e.CHAT_ABLY_APP_ID}`,
      endpoint: "https://realtime.ably.io",
      secretRef: "CHAT_ABLY_API_KEY",
      region: "global",
      priority: 110,
      config: {
        provider: "ably",
        appId: e.CHAT_ABLY_APP_ID,
        accountId: "EkSxWA",
        accessTokenEnv: "CHAT_ABLY_ACCESS_TOKEN",
        plan: "free",
        freeLimits: { realtime_messages_month: 6_000_000, concurrent_connections: 200 },
        note: "Tokens are issued server-side with per-channel subscribe capability.",
      },
      activate: true,
    },
    {
      kind: "ably",
      name: "ably-clgwalamatch-2",
      roles: ["realtime"],
      quotaScope: `ably:${e.CHAT_ABLY_APP_ID_2}`,
      endpoint: "https://realtime.ably.io",
      secretRef: "CHAT_ABLY_API_KEY_2",
      region: "global",
      priority: 105,
      config: {
        provider: "ably",
        appId: e.CHAT_ABLY_APP_ID_2,
        accountId: "1F4_Yw",
        accessTokenEnv: "CHAT_ABLY_ACCESS_TOKEN_2",
        plan: "free",
        freeLimits: { realtime_messages_month: 6_000_000, concurrent_connections: 200 },
      },
      activate: true,
    },
    {
      kind: "r2",
      name: "r2-cwm-profile-media",
      roles: ["media", "backup"],
      quotaScope: `r2:${e.R2_BUCKET}`,
      endpoint: e.R2_ACCOUNT_ID
        ? `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
        : null,
      secretRef: "R2_SECRET_ACCESS_KEY",
      region: "auto",
      priority: 80,
      config: {
        provider: "cloudflare-r2",
        bucket: e.R2_BUCKET,
        accountId: e.R2_ACCOUNT_ID,
        backupPrefix: e.CHAT_BACKUP_PREFIX ?? "backups/chatmesh",
        note: "Existing working media bucket; backups use a private prefix.",
      },
      activate: true,
    },
    {
      kind: "laptop-gateway",
      name: "laptop-ws-gateway",
      roles: ["realtime", "gateway"],
      quotaScope: "laptop:self",
      endpoint: e.CHAT_LAPTOP_GATEWAY_URL ?? null,
      secretRef: "CHATMESH_LAPTOP_NODE_SECRET",
      region: "home",
      priority: 120,
      config: {
        provider: "laptop",
        transport: "websocket",
        tokenSecretEnv: "CHAT_REALTIME_TOKEN_SECRET",
        note: "Native WebSocket gateway implemented (services/laptop-gateway). Add endpoint when laptop access is provided, then activate.",
      },
      activate: false,
    },
    {
      kind: "cloudflare-do",
      name: "cloudflare-controller-b",
      roles: ["controller"],
      quotaScope: `cloudflare:${e.CHAT_CF_ACCOUNT_ID}`,
      endpoint: "https://api.cloudflare.com",
      secretRef: "CHAT_CF_GLOBAL_KEY",
      region: "global",
      priority: 100,
      config: {
        provider: "cloudflare",
        accountId: e.CHAT_CF_ACCOUNT_ID,
        credentialNote:
          "Provided credential is a legacy Global API key; rotate to a scoped Account API token before production use.",
        note: "Controller replica not deployed yet; register Worker/DO after deploy, then activate.",
      },
      activate: false,
    },
    {
      kind: "cloudflare-do",
      name: "cloudflare-controller-a",
      roles: ["controller"],
      quotaScope: `cloudflare:${e.CHAT_CF_ACCOUNT_ID_2}`,
      endpoint: "https://api.cloudflare.com",
      secretRef: "CHAT_CF_GLOBAL_KEY_2",
      region: "global",
      priority: 95,
      config: {
        provider: "cloudflare",
        accountId: e.CHAT_CF_ACCOUNT_ID_2,
        credentialNote:
          "Provided credential is a legacy Global API key; rotate to a scoped Account API token before production use.",
        note: "Controller replica not deployed yet; register Worker/DO after deploy, then activate.",
      },
      activate: false,
    },
  ];

  const db = getDb();
  for (const def of definitions) {
    const [existing] = await db
      .select({
        id: providerNodes.id,
        state: providerNodes.state,
        version: providerNodes.version,
      })
      .from(providerNodes)
      .where(and(eq(providerNodes.kind, def.kind), eq(providerNodes.name, def.name)))
      .limit(1);
    if (existing) {
      console.log(`skip  ${def.kind}/${def.name} (exists, state=${existing.state})`);
      continue;
    }
    let node = await registerNode(
      db,
      {
        kind: def.kind,
        name: def.name,
        roles: def.roles,
        quotaScope: def.quotaScope,
        endpoint: def.endpoint,
        secretRef: def.secretRef,
        region: def.region,
        priority: def.priority,
        config: def.config,
        ownerApproved: def.activate,
      },
      "system:chatmesh-register-providers",
      "verified credential registration",
    );
    if (def.activate) {
      for (const to of ["verifying", "healthy"] as const) {
        const moved = await transitionNode(db, {
          id: node.id,
          to,
          expectedVersion: node.version,
          actor: "system:chatmesh-register-providers",
          reason: "credential verified during registration",
        });
        if (!moved.ok)
          throw new Error(`transition failed for ${def.name}: ${moved.code}`);
        node = moved.node;
      }
    }
    console.log(
      `added ${def.kind}/${def.name} state=${node.state} approved=${node.ownerApproved}`,
    );
  }
  console.log("done");
  process.exit(0);
}

main().catch((error) => {
  console.error(
    "register-providers failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
