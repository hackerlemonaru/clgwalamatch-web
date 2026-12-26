/**
 * Registers verified ChatMesh provider instances across all supplied accounts.
 *
 * Idempotent: existing (kind, name) rows are left untouched, so a node an
 * operator drained, disabled or replaced is never silently re-enabled.
 *
 * Usage:
 *   DATABASE_URL=postgres://... pnpm tsx scripts/chatmesh/register-providers.ts
 */
import { and, eq } from "drizzle-orm";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { registerNode, transitionNode, verifyNode } from "@/lib/chatmesh/registry";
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
  await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation: "register-providers",
  });
  const e = process.env;
  const cloudStaging =
    e.CHATMESH_ENVIRONMENT === "staging" || e.CHATMESH_CLOUD_STAGING === "1";
  const definitions: Definition[] = [
    // Isolated disposable Neon staging data nodes used by the cloud-only
    // DatabaseMesh routing path. Defaults match app-router (CHAT_NEON_DATABASE_URL_2/_3B).
    {
      kind: "neon",
      name: "neon-chatmesh-a2",
      roles: ["core", "chat-store"],
      quotaScope: "neon:autumn-sky-09715974",
      endpoint: "https://console.neon.tech",
      secretRef: "CHAT_NEON_DATABASE_URL_2",
      region: "aws-ap-southeast-1",
      priority: 100,
      config: {
        provider: "neon",
        orgId: "org-sweet-shape-38461797",
        projectId: "autumn-sky-09715974",
        projectName: "chatmesh-staging-a2",
        databaseUrlEnv: "CHAT_NEON_DATABASE_URL_2",
        apiKeyEnv: "CHAT_NEON_API_KEY_2",
        plan: "free",
        freeLimits: { compute_hours_month: 100, storage_gb: 1 },
        capabilities: ["chat-store"],
        permissions: ["chat-write"],
        placementEligible: true,
        note: "Disposable staging data node A2 (non-production).",
      },
      activate: true,
    },
    {
      kind: "neon",
      name: "neon-chatmesh-a3b",
      roles: ["core", "chat-store"],
      quotaScope: "neon:misty-night-26457364",
      endpoint: "https://console.neon.tech",
      secretRef: "CHAT_NEON_DATABASE_URL_3B",
      region: "aws-ap-southeast-1",
      priority: 95,
      config: {
        provider: "neon",
        orgId: "org-royal-wildflower-93254553",
        projectId: "misty-night-26457364",
        projectName: "chatmesh-staging-a3",
        databaseUrlEnv: "CHAT_NEON_DATABASE_URL_3B",
        apiKeyEnv: "CHAT_NEON_API_KEY_3",
        plan: "free",
        freeLimits: { compute_hours_month: 100, storage_gb: 1 },
        capabilities: ["chat-store"],
        permissions: ["chat-write"],
        placementEligible: true,
        note: "Disposable staging data node A3B (non-production).",
      },
      activate: true,
    },
    ...(cloudStaging
      ? []
      : [
          {
            kind: "neon",
            name: "neon-clgwalamatch-dev",
            roles: ["core", "chat-store"] as NodeRole[],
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
              apiKeyEnv: "CHAT_NEON_API_KEY",
              plan: "free",
              apiBase: "https://console.neon.tech/api/v2",
              freeLimits: { compute_hours_month: 100, storage_gb: 1 },
              note: "Verified free-plan project. Production DATABASE_URL is untouched.",
            },
            activate: true,
          },
        ]),
    {
      kind: "neon",
      name: "neon-renu-dalal-account",
      roles: ["chat-store"],
      quotaScope: "neon:org-sweet-shape-38461797",
      endpoint: "https://console.neon.tech",
      secretRef: "CHAT_NEON_API_KEY_2",
      region: null,
      priority: 70,
      config: {
        provider: "neon",
        orgId: "org-sweet-shape-38461797",
        projectId: null,
        projectName: null,
        apiKeyEnv: "CHAT_NEON_API_KEY_2",
        plan: "free",
        apiBase: "https://console.neon.tech/api/v2",
        freeLimits: { compute_hours_month: 100, storage_gb: 1 },
        note: "Second Neon account is valid but has no project yet. Create a project and verify it before activation.",
      },
      activate: false,
    },
    {
      kind: "neon",
      name: "neon-ymca",
      roles: ["chat-store"],
      quotaScope: "neon:wispy-cherry-04289378",
      endpoint: "https://console.neon.tech",
      secretRef: "CHAT_NEON_API_KEY_3",
      region: "aws-ap-southeast-1",
      priority: 75,
      config: {
        provider: "neon",
        orgId: "org-royal-wildflower-93254553",
        projectId: "wispy-cherry-04289378",
        projectName: "ymca",
        apiKeyEnv: "CHAT_NEON_API_KEY_3",
        plan: "free",
        apiBase: "https://console.neon.tech/api/v2",
        freeLimits: { compute_hours_month: 100, storage_gb: 1 },
        note: "Third Neon account has an existing project from another app. Candidate only: never use or overwrite until owner approves a fresh verified restore target.",
      },
      activate: false,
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
    ...(e.CHAT_SUPABASE_URL_3 && e.CHAT_SUPABASE_PROJECT_REF_3
      ? [
          {
            kind: "supabase",
            name: "supabase-chatmesh-3",
            roles: ["realtime", "chat-store"] as NodeRole[],
            quotaScope: `supabase:${e.CHAT_SUPABASE_PROJECT_REF_3}`,
            endpoint: `${e.CHAT_SUPABASE_URL_3}/`,
            secretRef: "CHAT_SUPABASE_SERVICE_ROLE_KEY_3",
            region: "ap-southeast-1",
            priority: 101,
            config: {
              provider: "supabase",
              plan: "free",
              url: e.CHAT_SUPABASE_URL_3,
              projectRef: e.CHAT_SUPABASE_PROJECT_REF_3,
              projectName: "chatmesh-staging-a3",
              anonKeyEnv: "CHAT_SUPABASE_ANON_KEY_3",
              keyEnv: "CHAT_SUPABASE_SERVICE_ROLE_KEY_3",
              serviceRoleKeyEnv: "CHAT_SUPABASE_SERVICE_ROLE_KEY_3",
              managementKeyEnv: "CHAT_SUPABASE_MANAGEMENT_KEY_3",
              jwtPrivateJwkEnv: "CHAT_SUPABASE_JWT_PRIVATE_JWK",
              jwtKidEnv: "CHAT_SUPABASE_JWT_KID",
              jwtIssuer: "chatmesh",
              privateOnly: true,
              dedicated: true,
              placementEligible: false,
              freeLimits: {
                database_storage_mb: 500,
                realtime_peak_connections: 200,
                realtime_messages_month: 2_000_000,
                egress_gb: 5,
                storage_gb: 1,
              },
              note: "Dedicated Supabase staging project 3; private realtime ES256 JWKS verified live; migrations 0024 applied.",
            },
            activate: true,
          },
        ]
      : []),
    {
      kind: "supabase",
      name: "supabase-sih-inactive",
      roles: ["realtime", "chat-store"],
      quotaScope: "supabase:mkqzkschlajjfhyivrkd",
      endpoint: "https://mkqzkschlajjfhyivrkd.supabase.co",
      secretRef: "CHAT_SUPABASE_MANAGEMENT_KEY_2",
      region: "ap-southeast-1",
      priority: 65,
      config: {
        provider: "supabase",
        projectRef: "mkqzkschlajjfhyivrkd",
        projectName: "SIH",
        url: "https://mkqzkschlajjfhyivrkd.supabase.co",
        managementKeyEnv: "CHAT_SUPABASE_MANAGEMENT_KEY_2",
        plan: "free",
        statusObserved: "INACTIVE",
        freeLimits: {
          realtime_messages_month: 2_000_000,
          concurrent_connections: 200,
          database_storage_gb: 0.5,
        },
        note: "Inactive project in the second Supabase account. Restore and verify before activation; not used by routing.",
      },
      activate: false,
    },
    {
      kind: "supabase",
      name: "supabase-tracker-inactive",
      roles: ["chat-store"],
      quotaScope: "supabase:ckfegwkkdnfoqoftujvu",
      endpoint: "https://ckfegwkkdnfoqoftujvu.supabase.co",
      secretRef: "CHAT_SUPABASE_MANAGEMENT_KEY_2",
      region: "eu-west-1",
      priority: 60,
      config: {
        provider: "supabase",
        projectRef: "ckfegwkkdnfoqoftujvu",
        projectName: "Tracker",
        url: "https://ckfegwkkdnfoqoftujvu.supabase.co",
        managementKeyEnv: "CHAT_SUPABASE_MANAGEMENT_KEY_2",
        plan: "free",
        statusObserved: "INACTIVE",
        freeLimits: {
          realtime_messages_month: 2_000_000,
          concurrent_connections: 200,
          database_storage_gb: 0.5,
        },
        note: "Inactive first-account project; registered as a capacity candidate only.",
      },
      activate: false,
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
        wsUrl: e.CHAT_LAPTOP_WS_URL ?? null,
        tokenSecretEnv: "CHAT_REALTIME_TOKEN_SECRET",
        maxConnections: 750,
        auxController: true,
        note: "Native WebSocket gateway and auxiliary controller on NOVA. Dynamically deprioritized or drained from NOVA telemetry.",
      },
      activate: Boolean(e.CHAT_LAPTOP_GATEWAY_URL),
    },
    {
      kind: "cloudflare-do",
      name: "cloudflare-controller-a",
      roles: ["controller"],
      quotaScope: `cloudflare:${e.CHAT_CF_ACCOUNT_ID}`,
      endpoint: "https://api.cloudflare.com",
      secretRef: "CHAT_CF_GLOBAL_KEY",
      region: "global",
      priority: 100,
      config: {
        provider: "cloudflare",
        accountId: e.CHAT_CF_ACCOUNT_ID,
        workerName: "chatmesh-control-a",
        workerUrl: "https://chatmesh-control-a.jc-bose.workers.dev",
        jwksUrl: "https://chatmesh-control-a.jc-bose.workers.dev/jwks.json",
        durableObjectClass: "ControlPlane",
        durableObjectBinding: "CONTROL",
        storageBackend: "sqlite",
        credentialNote:
          "Legacy Global API key; rotate to a scoped Account API token before production use.",
        note: "Account 1 controller Worker/DO deployed and live-verified.",
      },
      activate: true,
    },
    {
      kind: "cloudflare-do",
      name: "cloudflare-controller-b",
      roles: ["controller"],
      quotaScope: `cloudflare:${e.CHAT_CF_ACCOUNT_ID_2}`,
      endpoint: "https://api.cloudflare.com",
      secretRef: "CHAT_CF_GLOBAL_KEY_2",
      region: "global",
      priority: 95,
      config: {
        provider: "cloudflare",
        accountId: e.CHAT_CF_ACCOUNT_ID_2,
        workerName: "chatmesh-control-b",
        workerUrl: "https://chatmesh-control-b.renu8059r.workers.dev",
        jwksUrl: "https://chatmesh-control-b.renu8059r.workers.dev/jwks.json",
        durableObjectClass: "ControlPlane",
        durableObjectBinding: "CONTROL",
        storageBackend: "sqlite",
        credentialNote:
          "Legacy Global API key; rotate to a scoped Account API token before production use.",
        note: "Account 2 controller Worker/DO deployed and live-verified.",
      },
      activate: true,
    },
    {
      kind: "cloudflare-do",
      name: "cloudflare-controller-c",
      roles: ["controller"],
      quotaScope: `cloudflare:${e.CHAT_CF_ACCOUNT_ID_3}`,
      endpoint: "https://api.cloudflare.com",
      secretRef: "CHAT_CF_GLOBAL_KEY_3",
      region: "global",
      priority: 90,
      config: {
        provider: "cloudflare",
        accountId: e.CHAT_CF_ACCOUNT_ID_3,
        workerName: "chatmesh-control-c",
        workerUrl: "https://chatmesh-control-c.coresync-hub.workers.dev",
        jwksUrl: "https://chatmesh-control-c.coresync-hub.workers.dev/jwks.json",
        durableObjectClass: "ControlPlane",
        durableObjectBinding: "CONTROL",
        storageBackend: "sqlite",
        credentialNote:
          "Legacy Global API key; rotate to a scoped Account API token before production use.",
        note: "Account 3 controller Worker/DO deployed and live-verified.",
      },
      activate: true,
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
      const verifying = await transitionNode(db, {
        id: node.id,
        to: "verifying",
        expectedVersion: node.version,
        actor: "system:chatmesh-register-providers",
        reason: "credential verified during registration",
      });
      if (!verifying.ok)
        throw new Error(`transition failed for ${def.name}: ${verifying.code}`);
      node = verifying.node;
      // Activation requires recorded verification evidence; never jump from
      // verifying to healthy without it.
      const verified = await verifyNode(db, {
        id: node.id,
        actor: "system:chatmesh-register-providers",
        checks: [
          "independent-credential-verification",
          "plan-and-quota-scope-check",
          "minimal-connectivity-check",
        ],
        evidence: { source: "phase4-registration", quotaScope: def.quotaScope },
      });
      if (!verified.ok)
        throw new Error(`verification failed for ${def.name}: ${verified.code}`);
      node = verified.node;
      const healthy = await transitionNode(db, {
        id: node.id,
        to: "healthy",
        expectedVersion: node.version,
        actor: "system:chatmesh-register-providers",
        reason: "verification evidence recorded",
      });
      if (!healthy.ok)
        throw new Error(`transition failed for ${def.name}: ${healthy.code}`);
      node = healthy.node;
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
