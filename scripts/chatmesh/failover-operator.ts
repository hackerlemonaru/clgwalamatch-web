/**
 * Reliable manual fenced failover operator workflow.
 *
 * Commands:
 *   --detect   --partition=<key>
 *   --plan     --partition=<key> --to=<nodeId|name> --actor=<operator> [--reason=<text>] [--max-lag-ms=300000]
 *   --execute  --plan-file=<signed-plan.json>
 *   --rollback --plan-file=<signed-plan.json> --actor=<operator>
 *
 * Safety:
 * - Plans are HMAC-SHA256 signed (CHAT_FAILOVER_SIGNING_KEY or CHAT_CHANNEL_SECRET).
 * - A plan expires after CHAT_FAILOVER_PLAN_WINDOW_MS (default 10 min) and a
 *   rollback deadline is stored (CHAT_FAILOVER_ROLLBACK_DEADLINE_MS, default 30 min).
 * - Execution re-checks placement epoch/version, target health and lag, then
 *   calls the existing fenced `failoverUnavailablePartition` (no automatic
 *   promotion; old-writer fencing remains mandatory).
 * - Rollback re-checks source reachability and the signed deadline before
 *   calling the existing fenced `rollbackTransfer`.
 * - Every stage emits a structured alert to stdout/file and optional webhook.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { loadChatmeshEnv } from "./env";
import {
  assertDatabaseTarget,
  assertDatabaseTargets,
} from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { getDb } from "@/lib/db";
import { databasePlacements } from "@/lib/db/schema";
import {
  getAppMeshContext,
  resetAppMeshForTests,
} from "@/lib/chatmesh/dbmesh/app-router";
import {
  failoverUnavailablePartition,
  replicationLagMs,
} from "@/lib/chatmesh/dbmesh/replication";
import {
  assertLagWithinBound,
  buildFailoverPlan,
  emitFailoverAlert,
  failoverSigningKey,
  partitionMaxLagMs,
  rollbackEligibility,
  signFailoverPayload,
  signFailoverPlan,
  summarizeFailureDetection,
  verifyFailoverPlan,
  type SignedFailoverPlan,
} from "@/lib/chatmesh/dbmesh/failover-operator";

const args = process.argv.slice(2);
function flag(name: string): string | null {
  const prefix = `--${name}=`;
  const hit = args.find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}
function required(name: string): string {
  const value = flag(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

async function guardTargetsAllowUnreachable(operation: string): Promise<void> {
  const controlUrl = process.env.DATABASE_URL;
  if (!controlUrl) throw new Error("DATABASE_URL (control database) is required");
  await assertDatabaseTarget({ url: controlUrl, operation });
  const urls = new Set<string>();
  for (let i = 1; i <= 4; i += 1) {
    const url = process.env[`CHATMESH_DB_NODE_${i}_URL`];
    if (url) urls.add(url);
  }
  for (const key of ["CHAT_NEON_DATABASE_URL_2", "CHAT_NEON_DATABASE_URL_3B"]) {
    const url = process.env[key];
    if (url) urls.add(url);
  }
  await assertDatabaseTargets({
    targets: [...urls].map((url, index) => ({ label: `node${index + 1}`, url })),
    operation,
    connect: false,
  });
}

async function detect(partitionKey: string) {
  if (!process.env.CHATMESH_APP_MESH) process.env.CHATMESH_APP_MESH = "1";
  const control = getDb();
  const rows = await control
    .select()
    .from(databasePlacements)
    .where(eq(databasePlacements.partitionKey, partitionKey))
    .limit(1);
  const placement = rows[0];
  if (!placement || !placement.writerNodeId) {
    throw new Error(`failover_unknown_partition:${partitionKey}`);
  }
  const ctx = await getAppMeshContext();
  const nodes: Array<{
    id: string;
    name: string;
    reachable: boolean;
    role: "writer" | "standby";
  }> = [];
  for (const [id, adapter] of ctx.adapters) {
    const reachable = await adapter.ping().catch(() => false);
    nodes.push({
      id,
      name: adapter.name ?? id,
      reachable,
      role: id === placement.writerNodeId ? "writer" : "standby",
    });
  }
  const allLags = await replicationLagMs().catch(() => []);
  const lags = allLags.filter((item) => item.partitionKey === partitionKey);
  const observedLagMs = partitionMaxLagMs(lags);
  const summary = summarizeFailureDetection({
    partitionKey,
    writerNodeId: placement.writerNodeId,
    ownershipEpoch: Number(placement.ownershipEpoch),
    migrationState: placement.migrationState,
    nodes,
    observedLagMs,
  });
  return {
    summary,
    placement: {
      partitionKey,
      writerNodeId: placement.writerNodeId,
      ownershipEpoch: Number(placement.ownershipEpoch),
      version: placement.version,
      migrationState: placement.migrationState,
    },
    lags,
    adapters: nodes.map((n) => ({ id: n.id, name: n.name })),
  };
}

async function main() {
  const detectOnly = args.includes("--detect");
  const planOnly = args.includes("--plan");
  const executeOnly = args.includes("--execute");
  const rollbackOnly = args.includes("--rollback");
  if ([detectOnly, planOnly, executeOnly, rollbackOnly].filter(Boolean).length !== 1) {
    throw new Error("Specify exactly one of --detect, --plan, --execute, --rollback");
  }

  if (detectOnly || planOnly) {
    const partition = required("partition");
    const operation = "failover-operator";
    if (planOnly) await guardTargetsAllowUnreachable(operation);
    else await guardTargetsAllowUnreachable(operation);
    const result = await detect(partition);
    if (detectOnly) {
      emitFailoverAlert({
        at: new Date().toISOString(),
        severity: result.summary.failureDetected ? "warning" : "info",
        stage: "detect",
        operationId: "detect",
        operation: "detect",
        partitionKey: partition,
        actor: flag("actor") ?? "failover-operator",
        message: result.summary.reason,
        fromNodeId: result.placement.writerNodeId,
        ownershipEpoch: result.placement.ownershipEpoch,
        details: {
          failureDetected: result.summary.failureDetected,
          observedLagMs: result.summary.observedLagMs,
          nodes: result.summary.nodes,
        },
      });
      console.log(
        JSON.stringify(
          { action: "detect", ...result.summary, placement: result.placement },
          null,
          2,
        ),
      );
      return;
    }

    const targetArg = required("to");
    const target = result.adapters.find(
      (node) => node.id === targetArg || node.name === targetArg,
    );
    if (!target) throw new Error(`failover_unknown_target:${targetArg}`);
    if (target.id === result.placement.writerNodeId) {
      throw new Error("failover_target_is_current_writer");
    }
    const targetNode = result.summary.nodes.find((n) => n.id === target.id);
    if (!targetNode?.reachable) throw new Error("failover_target_unreachable");
    const maxLagMs = Math.max(
      0,
      Number(flag("max-lag-ms") ?? process.env.CHATMESH_FAILOVER_MAX_RPO_MS ?? 300_000),
    );
    assertLagWithinBound({
      observedLagMs: result.summary.observedLagMs,
      maxLagMs,
    });
    const payload = buildFailoverPlan({
      partitionKey: partition,
      fromNodeId: result.placement.writerNodeId,
      toNodeId: target.id,
      ownershipEpoch: result.placement.ownershipEpoch,
      actor: flag("actor") ?? "failover-operator",
      reason: flag("reason") ?? "manual_fenced_failover",
      maxLagMs,
      sourceReachable:
        result.summary.nodes.find((n) => n.id === result.placement.writerNodeId)
          ?.reachable ?? false,
      observedLagMs: result.summary.observedLagMs,
      planWindowMs: Number(process.env.CHAT_FAILOVER_PLAN_WINDOW_MS ?? 600_000),
      rollbackDeadlineMs: Number(
        process.env.CHAT_FAILOVER_ROLLBACK_DEADLINE_MS ?? 1_800_000,
      ),
    });
    const signed = signFailoverPlan(payload, failoverSigningKey());
    const out =
      flag("out") ??
      `.secrets/failover-plan-${partition.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;
    writeFileSync(out, JSON.stringify(signed, null, 2));
    emitFailoverAlert({
      at: new Date().toISOString(),
      severity: "warning",
      stage: "plan_signed",
      operationId: payload.operationId,
      operation: "failover",
      partitionKey: partition,
      actor: payload.actor,
      message: `signed failover plan ${payload.fromNodeId} -> ${payload.toNodeId}`,
      fromNodeId: payload.fromNodeId,
      toNodeId: payload.toNodeId,
      ownershipEpoch: payload.ownershipEpoch,
      details: {
        expiresAt: payload.expiresAt,
        recoveryDeadlineAt: payload.recoveryDeadlineAt,
        maxLagMs,
        observedLagMs: payload.observedLagMs,
        failureDetected: result.summary.failureDetected,
        failureReason: result.summary.reason,
      },
    });
    console.log(
      JSON.stringify(
        {
          action: "plan",
          out,
          signature: signed.signature,
          ...payload,
          failureDetected: result.summary.failureDetected,
          failureReason: result.summary.reason,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (executeOnly) {
    const planFile = required("plan-file");
    if (!existsSync(planFile)) throw new Error(`failover_plan_file_missing:${planFile}`);
    const signed = JSON.parse(readFileSync(planFile, "utf8")) as SignedFailoverPlan;
    const secret = failoverSigningKey();
    const verification = verifyFailoverPlan(signed, {
      secret,
      operation: "failover",
      deadlineKind: "expiry",
    });
    if (!verification.ok) {
      throw new Error(`failover_plan_invalid:${verification.errors.join(",")}`);
    }
    const plan = signed.payload;
    await guardTargetsAllowUnreachable("failover-operator");
    const result = await detect(plan.partitionKey);
    if (result.placement.writerNodeId !== plan.fromNodeId) {
      throw new Error("failover_plan_stale:writer_changed");
    }
    if (result.placement.ownershipEpoch !== plan.ownershipEpoch) {
      throw new Error("failover_plan_stale:ownership_epoch_changed");
    }
    const targetNode = result.summary.nodes.find((n) => n.id === plan.toNodeId);
    if (!targetNode?.reachable) throw new Error("failover_target_unreachable");
    assertLagWithinBound({
      observedLagMs: result.summary.observedLagMs,
      maxLagMs: plan.maxLagMs,
    });
    // Preflight the target baseline + checkpoint BEFORE the fenced failover
    // primitive claims the placement. A missing baseline would otherwise fence
    // the healthy source and leave the partition in rollback state.
    try {
      if (result.placement.migrationState !== "steady") {
        throw new Error(`partition_not_steady:${result.placement.migrationState}`);
      }
      const ctx = await getAppMeshContext();
      const targetAdapter = ctx.adapters.get(plan.toNodeId);
      if (!targetAdapter) throw new Error("target_adapter_missing");
      const baselineRows = await targetAdapter.sql<{ verified: boolean }[]>`
        select verified from replication_baselines
         where partition_key = ${plan.partitionKey}
           and source_node_id = ${plan.fromNodeId}::uuid
      `;
      if (!baselineRows[0]?.verified) {
        throw new Error("baseline_snapshot_missing_or_unverified");
      }
      const checkpointRows = await targetAdapter.sql<
        { source_epoch: string; last_change_id: string; updated_at: Date }[]
      >`
        select source_epoch, last_change_id, updated_at
          from replication_target_checkpoints
         where partition_key = ${plan.partitionKey}
           and source_node_id = ${plan.fromNodeId}::uuid
      `;
      const checkpoint = checkpointRows[0];
      if (!checkpoint) throw new Error("replication_checkpoint_missing");
      if (Number(checkpoint.source_epoch) < plan.ownershipEpoch) {
        throw new Error(
          `replication_checkpoint_stale_epoch:${checkpoint.source_epoch}<${plan.ownershipEpoch}`,
        );
      }
      const rpoBoundMs = Math.max(
        0,
        Date.now() - new Date(checkpoint.updated_at).getTime(),
      );
      if (rpoBoundMs > plan.maxLagMs) {
        throw new Error(`recovery_point_unsuitable:rpoBoundMs=${rpoBoundMs}`);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 200) : "unknown";
      emitFailoverAlert({
        at: new Date().toISOString(),
        severity: "warning",
        stage: "preflight_failed",
        operationId: plan.operationId,
        operation: "failover",
        partitionKey: plan.partitionKey,
        actor: plan.actor,
        message: `failover preflight refused: ${reason}`,
        fromNodeId: plan.fromNodeId,
        toNodeId: plan.toNodeId,
        ownershipEpoch: plan.ownershipEpoch,
      });
      throw new Error(`failover_preflight_failed:${reason}`);
    }
    emitFailoverAlert({
      at: new Date().toISOString(),
      severity: "critical",
      stage: "failover_started",
      operationId: plan.operationId,
      operation: "failover",
      partitionKey: plan.partitionKey,
      actor: plan.actor,
      message: "fenced failover execution started",
      fromNodeId: plan.fromNodeId,
      toNodeId: plan.toNodeId,
      ownershipEpoch: plan.ownershipEpoch,
      details: { observedLagMs: result.summary.observedLagMs, maxLagMs: plan.maxLagMs },
    });
    try {
      const failover = await failoverUnavailablePartition({
        partitionKey: plan.partitionKey,
        toNodeId: plan.toNodeId,
        actor: plan.actor,
        reason: plan.reason,
        maxAcceptableRpoMs: plan.maxLagMs,
      });
      const rollbackAuthorization = signFailoverPayload(
        {
          ...plan,
          operation: "rollback",
          operationId: plan.operationId,
          actor: plan.actor,
          maxLagMs: plan.maxLagMs,
        },
        secret,
      );
      const record = {
        action: "failover",
        executedAt: new Date().toISOString(),
        planSignature: signed.signature,
        rollbackAuthorization,
        rollbackDeadlineAt: plan.recoveryDeadlineAt,
        failover,
      };
      const out =
        flag("out") ??
        `.secrets/failover-result-${plan.partitionKey.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;
      writeFileSync(out, JSON.stringify(record, null, 2));
      emitFailoverAlert({
        at: new Date().toISOString(),
        severity: "critical",
        stage: "failover_completed",
        operationId: plan.operationId,
        operation: "failover",
        partitionKey: plan.partitionKey,
        actor: plan.actor,
        message: "fenced failover completed",
        fromNodeId: plan.fromNodeId,
        toNodeId: plan.toNodeId,
        ownershipEpoch: failover.placement.ownershipEpoch,
        details: {
          transferId: failover.transferId,
          rpoBoundMs: failover.rpoBoundMs,
          sourceFenced: failover.sourceFenced,
          baselineVerified: failover.baselineVerified,
          rollbackDeadlineAt: plan.recoveryDeadlineAt,
        },
      });
      console.log(JSON.stringify({ out, ...record }, null, 2));
    } catch (error) {
      emitFailoverAlert({
        at: new Date().toISOString(),
        severity: "critical",
        stage: "failover_failed",
        operationId: plan.operationId,
        operation: "failover",
        partitionKey: plan.partitionKey,
        actor: plan.actor,
        message: error instanceof Error ? error.message.slice(0, 200) : "unknown",
        fromNodeId: plan.fromNodeId,
        toNodeId: plan.toNodeId,
        ownershipEpoch: plan.ownershipEpoch,
      });
      throw error;
    }
    return;
  }

  // Rollback
  const planFile = required("plan-file");
  if (!existsSync(planFile)) throw new Error(`failover_plan_file_missing:${planFile}`);
  const signed = JSON.parse(readFileSync(planFile, "utf8")) as SignedFailoverPlan;
  const secret = failoverSigningKey();
  const verification = verifyFailoverPlan(signed, {
    secret,
    operation: "failover",
    deadlineKind: "recovery",
  });
  if (!verification.ok) {
    throw new Error(`failover_rollback_invalid:${verification.errors.join(",")}`);
  }
  const plan = signed.payload;
  await guardTargetsAllowUnreachable("failover-operator");
  const result = await detect(plan.partitionKey);
  const eligibility = rollbackEligibility({
    writerNodeId: result.placement.writerNodeId,
    fromNodeId: plan.fromNodeId,
    toNodeId: plan.toNodeId,
    migrationState: result.placement.migrationState,
  });
  if (!eligibility.allowed) {
    throw new Error(`failover_rollback_stale:${eligibility.reason}`);
  }
  const source = result.summary.nodes.find((n) => n.id === plan.fromNodeId);
  if (!source?.reachable) throw new Error("failover_rollback_source_unreachable");
  if (!process.env.CHATMESH_APP_MESH) process.env.CHATMESH_APP_MESH = "1";
  const ctx = await getAppMeshContext();
  emitFailoverAlert({
    at: new Date().toISOString(),
    severity: "critical",
    stage: "rollback_started",
    operationId: plan.operationId,
    operation: "rollback",
    partitionKey: plan.partitionKey,
    actor: flag("actor") ?? plan.actor,
    message: "signed fenced rollback started",
    fromNodeId: plan.toNodeId,
    toNodeId: plan.fromNodeId,
    ownershipEpoch: result.placement.ownershipEpoch,
    details: { rollbackDeadlineAt: plan.recoveryDeadlineAt },
  });
  try {
    const placement = await ctx.mesh.rollbackTransfer({
      partitionKey: plan.partitionKey,
      actor: flag("actor") ?? plan.actor,
    });
    const rollbackSignature = signFailoverPayload(
      {
        ...plan,
        operation: "rollback",
        ownershipEpoch: Number(
          placement.ownershipEpoch ?? result.placement.ownershipEpoch,
        ),
        actor: flag("actor") ?? plan.actor,
      },
      secret,
    );
    const record = {
      action: "rollback",
      executedAt: new Date().toISOString(),
      planSignature: signed.signature,
      rollbackSignature,
      placement,
    };
    const out =
      flag("out") ??
      `.secrets/failover-rollback-${plan.partitionKey.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;
    writeFileSync(out, JSON.stringify(record, null, 2));
    emitFailoverAlert({
      at: new Date().toISOString(),
      severity: "critical",
      stage: "rollback_completed",
      operationId: plan.operationId,
      operation: "rollback",
      partitionKey: plan.partitionKey,
      actor: flag("actor") ?? plan.actor,
      message: "fenced rollback completed",
      fromNodeId: plan.toNodeId,
      toNodeId: plan.fromNodeId,
      ownershipEpoch: Number(placement.ownershipEpoch ?? 0),
    });
    console.log(JSON.stringify({ out, ...record }, null, 2));
  } catch (error) {
    emitFailoverAlert({
      at: new Date().toISOString(),
      severity: "critical",
      stage: "rollback_failed",
      operationId: plan.operationId,
      operation: "rollback",
      partitionKey: plan.partitionKey,
      actor: flag("actor") ?? plan.actor,
      message: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
    throw error;
  }
  await resetAppMeshForTests().catch(() => undefined);
}

main()
  .then(() => {
    setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
  })
  .catch((error) => {
    console.error(
      "failover-operator failed:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
