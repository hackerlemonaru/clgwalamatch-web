import type { AdmissionLevel, NodeState } from "@/lib/chatmesh/quota/engine";

/**
 * Database placement state machine and migration gates.
 *
 * A network failure or an exhausted provider never promotes a replica. The
 * planner can only recommend a target and a migration state; cutover requires a
 * fresh verified checkpoint, a fenced old writer and operator confirmation.
 */

export type MigrationState =
  | "steady"
  | "planning"
  | "copying"
  | "syncing"
  | "verifying"
  | "fencing"
  | "cutover"
  | "rollback";

export type MigrationTarget = {
  nodeId: string;
  name: string;
  state: NodeState;
  ownerApproved: boolean;
  roles: string[];
  admission: AdmissionLevel;
  usableStorageGb: number;
  projectedMonthlyGrowthGb: number;
};

export type SourceForecast = {
  nodeId: string;
  admission: AdmissionLevel;
  usableStorageGb: number;
  monthsUntilFull: number;
};

export type PlacementPlan =
  | {
      action: "none";
      reason: string;
    }
  | {
      action: "prepare_migration" | "backpressure";
      reason: string;
      sourceNodeId: string;
      targetNodeId: string | null;
      steps: string[];
    };

const MIGRATION_TRANSITIONS: Record<MigrationState, MigrationState[]> = {
  steady: ["planning", "rollback"],
  planning: ["copying", "steady", "rollback"],
  copying: ["syncing", "rollback"],
  syncing: ["verifying", "rollback"],
  verifying: ["fencing", "rollback"],
  fencing: ["cutover", "rollback"],
  cutover: ["steady", "rollback"],
  rollback: ["steady", "planning"],
};

export function canAdvanceMigration(from: MigrationState, to: MigrationState): boolean {
  return MIGRATION_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isSafeReplacementTarget(target: MigrationTarget): boolean {
  return (
    target.ownerApproved &&
    target.roles.includes("chat-store") &&
    (target.state === "healthy" || target.state === "warning") &&
    (target.admission === "allow" || target.admission === "warn") &&
    target.usableStorageGb > 0
  );
}

/**
 * Plans migration before a database reaches its limit. Source with warn or
 * worse triggers preparation; decline/drain/stop without a safe target returns
 * backpressure instead of risking data loss or unapproved spend.
 */
export function planDatabasePlacement(input: {
  source: SourceForecast;
  targets: MigrationTarget[];
  requiredRunwayMonths?: number;
  minimumTargetHeadroomGb?: number;
}): PlacementPlan {
  const runway = input.requiredRunwayMonths ?? 2;
  const targetHeadroom = input.minimumTargetHeadroomGb ?? 0.05;
  if (input.source.admission === "allow" && input.source.monthsUntilFull > runway) {
    return { action: "none", reason: "source_has_runway" };
  }
  const candidates = input.targets
    .filter((target) => target.nodeId !== input.source.nodeId)
    .filter(isSafeReplacementTarget)
    .filter((target) => target.usableStorageGb >= targetHeadroom)
    .filter(
      (target) =>
        target.projectedMonthlyGrowthGb <= 0 ||
        target.usableStorageGb / target.projectedMonthlyGrowthGb >= runway,
    )
    .sort((a, b) => b.usableStorageGb - a.usableStorageGb);

  const steps = [
    "reserve destination capacity",
    "export source in repeatable-read snapshot",
    "restore into a fresh destination database",
    "verify table counts, checksums, message ids and stream watermarks",
    "stream remaining changes and verify caught-up replication",
    "fence old writer read-only and record fencing timestamp",
    "activate destination and bump route epoch",
    "replay queued writes with idempotency checks",
    "retain old database as rollback target until the soak window ends",
  ];

  if (candidates.length === 0) {
    return {
      action: "backpressure",
      reason: "no_safe_verified_destination",
      sourceNodeId: input.source.nodeId,
      targetNodeId: null,
      steps: [
        "stop new non-essential writes when the provider rejects writes",
        "keep durable pending state visible to clients",
        "recover a spare project or restore from the latest verified backup",
        ...steps,
      ],
    };
  }
  return {
    action: "prepare_migration",
    reason:
      input.source.admission === "allow"
        ? "runway_below_threshold"
        : "source_quota_pressure",
    sourceNodeId: input.source.nodeId,
    targetNodeId: candidates[0]!.nodeId,
    steps,
  };
}

/** Storage runway in months from usable remaining GB and monthly growth. */
export function monthsUntilFull(
  usableStorageGb: number,
  monthlyGrowthGb: number,
): number {
  if (usableStorageGb <= 0) return 0;
  if (monthlyGrowthGb <= 0) return Number.POSITIVE_INFINITY;
  return usableStorageGb / monthlyGrowthGb;
}
