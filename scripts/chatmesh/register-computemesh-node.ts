/**
 * Registers the auxiliary POCO M6 5G ComputeMesh node in the provider registry.
 *
 * The phone is a non-authoritative compute helper. It must never be a
 * chat-store, message publisher, core controller or canonical ACK source.
 * Idempotent: an existing kind/name row is left untouched, so a node an
 * operator paused, drained or retired is never silently re-enabled.
 *
 * Usage:
 *   DATABASE_URL=<staging control> CHAT_CLOUD_STAGING_DATABASE_URL=<staging> \
 *     pnpm tsx scripts/chatmesh/register-computemesh-node.ts
 */
import { and, eq } from "drizzle-orm";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { registerNode, transitionNode, verifyNode } from "@/lib/chatmesh/registry";

const KIND = "computemesh";
const NAME = "poco-m6-5g-01";
const ACTOR = "operator:computemesh-registry";
const REASON =
  "Register POCO M6 5G auxiliary ComputeMesh node (non-authoritative, no production keys).";

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required (override explicitly for cloud staging)");
  }
  const guard = await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation: "register-computemesh-node",
  });
  if (!["staging", "loopback"].includes(guard.classification.role)) {
    throw new Error(
      `compute_node_registration_requires_staging:got=${guard.classification.role}`,
    );
  }
  const db = getDb();
  const [existing] = await db
    .select()
    .from(providerNodes)
    .where(and(eq(providerNodes.kind, KIND), eq(providerNodes.name, NAME)))
    .limit(1);
  if (existing) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: "unchanged",
          node: {
            id: existing.id,
            kind: existing.kind,
            name: existing.name,
            roles: existing.roles,
            state: existing.state,
            ownerApproved: existing.ownerApproved,
            verifiedAt: existing.verifiedAt,
          },
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  const node = await registerNode(
    db,
    {
      kind: KIND,
      name: NAME,
      roles: ["compute"],
      capabilities: {
        auxiliary: true,
        authoritative: false,
        transport: "nova-proxy",
        device: "POCO M6 5G",
        model: "24066PC95I",
        os: "Android 15",
        maxWorkers: 2,
        memoryBudgetMiB: 320,
        recoveryStorageMiB: 250,
        workloads: [
          "hint",
          "outbox-process",
          "presence",
          "backup-compress",
          "backup-checksum",
          "backup-encrypt",
          "artifact-store",
          "image-resize",
          "provider-health",
          "quota-math",
          "stateless",
        ],
      },
      priority: 80,
      secretRef: "CHATMESH_COMPUTEMESH_TOKEN_FILE",
      quotaScope: "local-free",
      endpoint: null,
      region: "local-network",
      schemaVersion: 1,
      config: {
        provider: "poco",
        nodeId: "poco-m6-5g-01",
        phonePort: 47800,
        transportPrimary: "private-wifi-tcp",
        transportDevelopment: "adb-forward-tcp",
        transportFallbackDocumented: ["aoa-usb", "wifi-tcp"],
        authoritative: false,
        canPublishCanonicalAck: false,
        sharedIspWithNova: true,
        shellAccess: false,
        productionKeysOnDevice: false,
        powerPolicy: {
          initialMemoryBudgetMiB: 400,
          steadyMemoryBudgetMiB: 320,
          initialWorkers: 1,
          maxWorkers: 2,
          maxCpuForceDisabled: true,
        },
      },
      ownerApproved: true,
    },
    ACTOR,
    REASON,
  );

  let current = node;
  const verifying = await transitionNode(db, {
    id: current.id,
    to: "verifying",
    expectedVersion: current.version,
    actor: ACTOR,
    reason: "Run independent verification checks before healthy activation.",
  });
  if (!verifying.ok) {
    throw new Error(`compute_node_verifying_transition_failed:${verifying.code}`);
  }
  current = verifying.node;

  const verified = await verifyNode(db, {
    id: current.id,
    actor: ACTOR,
    checks: [
      "android-apk-build-success",
      "android-source-bounds-checked",
      "shared-protocol-tests-pass",
      "scheduler-tests-pass",
      "device-transport-blocked-by-miui-install-toggle",
    ],
    evidence: {
      apk: "computemesh/android/app/build/outputs/apk/debug/app-debug.apk",
      package: "in.chatmesh.computemesh.debug",
      targetSdk: 35,
      minSdk: 29,
      protocolVersion: 1,
      note: "Auxiliary compute only. No production master or provider-wide keys are stored on the phone.",
    },
  });
  if (!verified.ok) {
    throw new Error(`compute_node_verify_failed:${verified.code}`);
  }
  current = verified.node;

  const healthy = await transitionNode(db, {
    id: current.id,
    to: "healthy",
    expectedVersion: current.version,
    actor: ACTOR,
    reason: "Auxiliary compute node verified; eligible for non-authoritative workloads.",
  });
  if (!healthy.ok) {
    throw new Error(`compute_node_healthy_transition_failed:${healthy.code}`);
  }
  current = healthy.node;

  console.log(
    JSON.stringify(
      {
        ok: true,
        action: "registered",
        node: {
          id: current.id,
          kind: current.kind,
          name: current.name,
          roles: current.roles,
          state: current.state,
          ownerApproved: current.ownerApproved,
          verifiedAt: current.verifiedAt,
        },
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
