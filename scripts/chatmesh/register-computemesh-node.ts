/**
 * Registers and admits the auxiliary POCO M6 5G ComputeMesh node (B99).
 *
 * The phone is a non-authoritative compute helper. It is never a chat-store,
 * message publisher, core controller or canonical ACK source.
 *
 * Admission requires fresh authenticated device telemetry from the companion
 * daemon status file AND a successful physical workload verification. Without
 * that proof the node stays in `verifying`; an existing healthy node whose
 * heartbeat/verification expires is quarantined automatically. No checkpoint,
 * quota or message content is read; only the sanitized status file is used.
 *
 * Usage:
 *   DATABASE_URL=<staging control> CHAT_CLOUD_STAGING_DATABASE_URL=<staging> \
 *     COMPUTEMESH_STATUS_FILE=.secrets/computemesh-status.json \
 *     pnpm tsx scripts/chatmesh/register-computemesh-node.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";
import { evaluateComputeAdmission } from "@/lib/chatmesh/computemesh/admission.mjs";

loadChatmeshEnv();

import { getDb } from "@/lib/db";
import { providerNodes } from "@/lib/db/schema";
import { registerNode, transitionNode, verifyNode } from "@/lib/chatmesh/registry";
import type { NodeState } from "@/lib/chatmesh/quota/engine";

const KIND = "computemesh";
const NAME = "poco-m6-5g-01";
const ACTOR = "operator:computemesh-registry";
const REASON =
  "Register POCO M6 5G auxiliary ComputeMesh node (non-authoritative, no production keys).";
const OPERATOR_LOCKED = new Set<NodeState>(["draining", "read_only", "retired"]);

function admissionFromStatusFile(path: string, now = Date.now()) {
  if (!path || !existsSync(path)) {
    return {
      admitted: false,
      state: "unavailable" as const,
      reasons: ["status_file_missing"],
      checkedAt: new Date(now).toISOString(),
      verifiedWorkload: null,
      device: null as null | { model?: unknown; androidSdk?: unknown },
      telemetry: null,
    };
  }
  let status: Record<string, unknown>;
  try {
    status = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return {
      admitted: false,
      state: "unavailable" as const,
      reasons: ["status_file_invalid_json"],
      checkedAt: new Date(now).toISOString(),
      verifiedWorkload: null,
      device: null as null | { model?: unknown; androidSdk?: unknown },
      telemetry: null,
    };
  }
  const rawHeartbeat =
    typeof status.lastHeartbeatAt === "string"
      ? Date.parse(status.lastHeartbeatAt)
      : typeof status.lastHeartbeatAt === "number"
        ? status.lastHeartbeatAt
        : null;
  const verifiedRaw = status.lastVerifiedWorkload as
    { workload?: unknown; completedAt?: unknown; taskId?: unknown } | null | undefined;
  const verifiedCompletedAt =
    typeof verifiedRaw?.completedAt === "string"
      ? Date.parse(verifiedRaw.completedAt)
      : typeof verifiedRaw?.completedAt === "number"
        ? verifiedRaw.completedAt
        : null;
  const device = (status.phoneDevice ?? null) as {
    model?: unknown;
    androidSdk?: unknown;
  } | null;
  const telemetry = (status.phoneTelemetry ?? null) as Record<string, unknown> | null;
  const result = evaluateComputeAdmission(
    {
      connected: status.connected === true,
      lastHeartbeatAt: Number.isFinite(rawHeartbeat) ? rawHeartbeat : null,
      now,
      device,
      telemetry,
      lastVerifiedWorkload:
        verifiedRaw && typeof verifiedRaw.workload === "string"
          ? {
              workload: verifiedRaw.workload,
              completedAt: Number.isFinite(verifiedCompletedAt)
                ? (verifiedCompletedAt as number)
                : undefined,
            }
          : null,
    },
    {
      staleHeartbeatMs: Number(process.env.COMPUTEMESH_ADMISSION_STALE_MS ?? 15_000),
      verificationMaxAgeMs: Number(
        process.env.COMPUTEMESH_VERIFICATION_MAX_AGE_MS ?? 10 * 60_000,
      ),
    },
  );
  return { ...result, device, telemetry };
}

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
  const statusPath =
    process.argv
      .find((item) => item.startsWith("--status-file="))
      ?.slice("--status-file=".length) ??
    process.env.COMPUTEMESH_STATUS_FILE ??
    "/run/chatmesh-computemesh/computemesh.json";
  const admission = admissionFromStatusFile(statusPath);
  const db = getDb();
  let [current] = await db
    .select()
    .from(providerNodes)
    .where(and(eq(providerNodes.kind, KIND), eq(providerNodes.name, NAME)))
    .limit(1);

  if (!current) {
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
            "backup-checksum",
            "backup-compress",
            "backup-store",
            "image-process",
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
    const verifying = await transitionNode(db, {
      id: node.id,
      to: "verifying",
      expectedVersion: node.version,
      actor: ACTOR,
      reason: "Await authenticated physical telemetry and workload verification (B99).",
    });
    if (!verifying.ok) {
      throw new Error(`compute_node_verifying_transition_failed:${verifying.code}`);
    }
    current = verifying.node;
  }

  if (OPERATOR_LOCKED.has(current.state as NodeState)) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: "unchanged_operator_locked",
          admission,
          node: { id: current.id, state: current.state, verifiedAt: current.verifiedAt },
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  const statusReason = admission.admitted
    ? "authenticated physical telemetry and workload verification fresh"
    : `admission_denied:${admission.reasons.join(",")}`;

  if (!admission.admitted) {
    if (["healthy", "warning", "verifying"].includes(current.state)) {
      const quarantined = await transitionNode(db, {
        id: current.id,
        to: "quarantined",
        expectedVersion: current.version,
        actor: ACTOR,
        reason: `ComputeMesh health expired/not proven (${statusReason})`,
      });
      if (!quarantined.ok) {
        throw new Error(`compute_node_quarantine_failed:${quarantined.code}`);
      }
      current = quarantined.node;
      console.log(
        JSON.stringify(
          {
            ok: true,
            action: "quarantined_unverified",
            admission,
            node: {
              id: current.id,
              state: current.state,
              verifiedAt: current.verifiedAt,
            },
          },
          null,
          2,
        ),
      );
      process.exit(0);
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: "unchanged_unverified",
          admission,
          node: { id: current.id, state: current.state, verifiedAt: current.verifiedAt },
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  // Admitted: explicit verification evidence from the fresh authenticated status.
  if (current.state === "quarantined") {
    const reVerifying = await transitionNode(db, {
      id: current.id,
      to: "verifying",
      expectedVersion: current.version,
      actor: ACTOR,
      reason: `Re-admit with fresh authenticated telemetry (${statusReason})`,
    });
    if (!reVerifying.ok) {
      throw new Error(`compute_node_reverify_transition_failed:${reVerifying.code}`);
    }
    current = reVerifying.node;
  }
  if (current.state === "verifying") {
    const verified = await verifyNode(db, {
      id: current.id,
      actor: ACTOR,
      checks: [
        "authenticated-physical-device-telemetry",
        `physical-device:${String(admission.device?.model ?? "unknown").slice(0, 40)}`,
        `workload-verification:${admission.verifiedWorkload ?? "unknown"}`,
      ],
      evidence: {
        source: statusPath.replace(/^.*[\\/]/, ""),
        checkedAt: admission.checkedAt,
        verifiedWorkload: admission.verifiedWorkload,
        device: admission.device
          ? {
              model: admission.device.model ?? null,
              androidSdk: admission.device.androidSdk ?? null,
            }
          : null,
        telemetry: admission.telemetry
          ? {
              batteryTempC: admission.telemetry.batteryTempC ?? null,
              availableMemMiB: admission.telemetry.availableMemMiB ?? null,
              freeStorageMiB: admission.telemetry.freeStorageMiB ?? null,
            }
          : null,
        note: "Auxiliary compute only. No production keys or private content in registry.",
      },
    });
    if (!verified.ok) {
      throw new Error(`compute_node_verify_failed:${verified.code}`);
    }
    current = verified.node;
  }
  if (current.state !== "healthy") {
    const healthy = await transitionNode(db, {
      id: current.id,
      to: "healthy",
      expectedVersion: current.version,
      actor: ACTOR,
      reason: `Auxiliary compute admitted (${statusReason}).`,
    });
    if (!healthy.ok) {
      throw new Error(`compute_node_healthy_transition_failed:${healthy.code}`);
    }
    current = healthy.node;
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        action: current.state === "healthy" ? "admitted_healthy" : "unchanged",
        admission,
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
