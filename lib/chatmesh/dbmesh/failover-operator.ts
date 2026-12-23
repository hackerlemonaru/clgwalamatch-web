/**
 * Manual fenced failover operator workflow primitives.
 *
 * The existing DatabaseMesh failover/rollback primitives remain unchanged.
 * This module adds signed recovery plans, bounded validity/recovery deadlines,
 * replication-lag checks and alert emission around those primitives.
 * Automatic promotion is intentionally not implemented: old-writer fencing
 * and split-brain safety are verified by the existing fenced primitives, and
 * every failover/rollback remains an explicit signed operator action.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

export type FailoverPlanPayload = {
  version: 1;
  operation: "failover" | "rollback";
  operationId: string;
  partitionKey: string;
  fromNodeId: string;
  toNodeId: string;
  ownershipEpoch: number;
  createdAt: string;
  expiresAt: string;
  recoveryDeadlineAt: string;
  maxLagMs: number;
  actor: string;
  reason: string;
  sourceReachable: boolean | null;
  observedLagMs: number | null;
};

export type SignedFailoverPlan = {
  payload: FailoverPlanPayload;
  signature: string;
};

export type FailoverAlert = {
  at: string;
  severity: "info" | "warning" | "critical";
  stage: string;
  operationId: string;
  operation: "failover" | "rollback" | "detect";
  partitionKey: string;
  actor: string;
  message: string;
  fromNodeId?: string;
  toNodeId?: string;
  ownershipEpoch?: number;
  details?: Record<string, unknown>;
};

export function failoverSigningKey(
  env: Record<string, string | undefined> = process.env,
): string {
  const key = env.CHAT_FAILOVER_SIGNING_KEY ?? env.CHAT_CHANNEL_SECRET;
  if (!key || key.length < 16) {
    throw new Error(
      "failover_signing_key_missing: set CHAT_FAILOVER_SIGNING_KEY (>=16 chars)",
    );
  }
  return key;
}

/** Deterministic JSON so signatures survive round-trips through files. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function signFailoverPayload(
  payload: FailoverPlanPayload,
  secret: string,
): string {
  return createHmac("sha256", secret).update(canonicalJson(payload)).digest("hex");
}

export function signFailoverPlan(
  payload: FailoverPlanPayload,
  secret: string,
): SignedFailoverPlan {
  return { payload, signature: signFailoverPayload(payload, secret) };
}

export function verifyFailoverPlan(
  plan: SignedFailoverPlan,
  options: {
    secret: string;
    now?: Date;
    operation?: "failover" | "rollback";
    deadlineKind?: "expiry" | "recovery";
  },
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const payload = plan?.payload;
  if (!payload || typeof payload !== "object") {
    return { ok: false, errors: ["missing_payload"] };
  }
  if (payload.version !== 1) errors.push("unsupported_version");
  if (
    !payload.operationId ||
    !payload.partitionKey ||
    !payload.fromNodeId ||
    !payload.toNodeId
  ) {
    errors.push("missing_required_fields");
  }
  if (!Number.isFinite(payload.maxLagMs) || payload.maxLagMs < 0) {
    errors.push("invalid_max_lag");
  }
  const now = options.now ?? new Date();
  if (Number.isNaN(Date.parse(payload.expiresAt))) errors.push("invalid_expires_at");
  if (Number.isNaN(Date.parse(payload.recoveryDeadlineAt))) {
    errors.push("invalid_recovery_deadline");
  }
  if (options.operation && payload.operation !== options.operation) {
    errors.push(`operation_mismatch:${payload.operation}`);
  }
  // `expiresAt` bounds when a signed failover plan may be executed. A signed
  // rollback uses the longer recovery deadline instead, so a failover that was
  // legally executed before expiry can still be rolled back inside its window.
  if (
    options.deadlineKind !== "recovery" &&
    Date.parse(payload.expiresAt) < now.getTime()
  ) {
    errors.push("plan_expired");
  }
  if (Date.parse(payload.recoveryDeadlineAt) < now.getTime()) {
    errors.push("recovery_deadline_passed");
  }
  const expected = signFailoverPayload(payload, options.secret);
  if (!plan.signature || plan.signature.length !== expected.length) {
    errors.push("invalid_signature");
  } else {
    const a = Buffer.from(expected, "hex");
    const b = Buffer.from(plan.signature, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) errors.push("invalid_signature");
  }
  return { ok: errors.length === 0, errors };
}

export function buildFailoverPlan(input: {
  partitionKey: string;
  fromNodeId: string;
  toNodeId: string;
  ownershipEpoch: number;
  actor: string;
  reason: string;
  maxLagMs: number;
  sourceReachable: boolean | null;
  observedLagMs: number | null;
  planWindowMs?: number;
  rollbackDeadlineMs?: number;
  now?: Date;
}): FailoverPlanPayload {
  const now = input.now ?? new Date();
  const planWindowMs = Math.max(30_000, input.planWindowMs ?? 600_000);
  const rollbackDeadlineMs = Math.max(
    planWindowMs,
    input.rollbackDeadlineMs ?? 1_800_000,
  );
  return {
    version: 1,
    operation: "failover",
    operationId: randomUUID(),
    partitionKey: input.partitionKey,
    fromNodeId: input.fromNodeId,
    toNodeId: input.toNodeId,
    ownershipEpoch: input.ownershipEpoch,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + planWindowMs).toISOString(),
    recoveryDeadlineAt: new Date(now.getTime() + rollbackDeadlineMs).toISOString(),
    maxLagMs: Math.max(0, Math.floor(input.maxLagMs)),
    actor: input.actor,
    reason: input.reason,
    sourceReachable: input.sourceReachable,
    observedLagMs: input.observedLagMs,
  };
}

export function assertLagWithinBound(input: {
  observedLagMs: number | null;
  maxLagMs: number;
}): void {
  if (input.observedLagMs === null) {
    // Source unreachable: the fenced failover primitive still enforces the
    // checkpoint RPO bound (maxAcceptableRpoMs) against the last durable target
    // checkpoint; the plan records null observed lag.
    return;
  }
  if (input.observedLagMs > input.maxLagMs) {
    throw new Error(
      `failover_lag_exceeds_max:observedMs=${input.observedLagMs}:maxMs=${input.maxLagMs}`,
    );
  }
}

export function partitionMaxLagMs(
  lags: Array<{ oldestChangeAgeMs?: number; checkpointAgeMs?: number }>,
): number | null {
  if (lags.length === 0) return null;
  const values = lags.map((item) =>
    Math.max(Number(item.oldestChangeAgeMs ?? 0), Number(item.checkpointAgeMs ?? 0)),
  );
  return Math.max(...values);
}

export function summarizeFailureDetection(input: {
  partitionKey: string;
  writerNodeId: string;
  ownershipEpoch: number;
  migrationState: string;
  nodes: Array<{
    id: string;
    name: string;
    reachable: boolean;
    role: "writer" | "standby";
  }>;
  observedLagMs: number | null;
}): {
  partitionKey: string;
  failureDetected: boolean;
  reason: string;
  writerNodeId: string;
  ownershipEpoch: number;
  migrationState: string;
  nodes: Array<{
    id: string;
    name: string;
    reachable: boolean;
    role: "writer" | "standby";
  }>;
  observedLagMs: number | null;
  recommendedAction: "none" | "manual_fenced_failover";
} {
  const writer = input.nodes.find((node) => node.id === input.writerNodeId);
  const standbys = input.nodes.filter((node) => node.role === "standby");
  const writerReachable = writer?.reachable ?? false;
  let failureDetected = false;
  let reason = "writer_reachable";
  if (!writer) {
    failureDetected = true;
    reason = "writer_not_configured";
  } else if (standbys.length === 0) {
    failureDetected = true;
    reason = "no_standby_node";
  } else if (!standbys.some((node) => node.reachable)) {
    failureDetected = true;
    reason = "no_reachable_standby";
  } else if (!writerReachable) {
    failureDetected = true;
    reason = "writer_unreachable";
  } else if (input.migrationState !== "steady") {
    failureDetected = true;
    reason = `placement_not_steady:${input.migrationState}`;
  }
  return {
    ...input,
    failureDetected,
    reason,
    recommendedAction:
      failureDetected && reason !== "no_reachable_standby"
        ? "manual_fenced_failover"
        : "none",
  };
}

export function rollbackEligibility(input: {
  writerNodeId: string;
  fromNodeId: string;
  toNodeId: string;
  migrationState: string;
}): { allowed: boolean; reason: string } {
  // rollbackTransfer resumes the original source only while it is still the
  // recorded writer after a failed/paused claim. A completed failover moves
  // the writer to toNodeId and needs a fresh signed failback plan instead.
  if (input.writerNodeId === input.fromNodeId) {
    if (["rollback", "failed", "fencing"].includes(input.migrationState)) {
      return { allowed: true, reason: "failed_before_cutover" };
    }
    return { allowed: false, reason: "no_failed_transfer_to_rollback" };
  }
  if (input.writerNodeId === input.toNodeId) {
    return { allowed: false, reason: "completed_failover_requires_reverse_plan" };
  }
  return { allowed: false, reason: "writer_is_not_part_of_plan" };
}

export function emitFailoverAlert(
  alert: FailoverAlert,
  options: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
  } = {},
): void {
  const env = options.env ?? process.env;
  const line = JSON.stringify(alert);
  try {
    console.error(`[failover-alert] ${line}`);
  } catch {
    // ignore logging failure
  }
  const file =
    env.CHAT_FAILOVER_ALERT_FILE ?? path.join(".secrets", "failover-alerts.jsonl");
  try {
    const dir = path.dirname(file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${line}\n`, "utf8");
  } catch {
    // alert file failure must not break the failover step
  }
  const webhook = env.CHAT_FAILOVER_ALERT_WEBHOOK;
  if (webhook) {
    const fetchImpl = options.fetchImpl ?? fetch;
    void fetchImpl(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: line,
      signal: AbortSignal.timeout(3000),
    }).catch(() => undefined);
  }
}
