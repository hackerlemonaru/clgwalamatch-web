/**
 * DAU x workload forecast for the zero-cost Neon free plan.
 *
 * Planning estimates, not provider guarantees. The model separates:
 * - per-project (per-node) budgets: 100 CU-h/month, 1 GB storage, 5 GB public
 *   transfer, 10 branches;
 * - account-level storage: 20 GB shared across all projects in the Neon account;
 * - cluster budgets: writer compute + standby replication compute, each node
 *   has its own 100 CU-h/month project budget;
 * - safe budget (100 - reserveFraction) versus hard provider cap (100%).
 *
 * Database awake time is derived from session wake events distributed across an
 * explicit user activity window. Each wake keeps Neon awake for the session
 * duration or the 5-minute fixed autosuspend tail, whichever is longer. Tails
 * overlap, so the model uses Poisson coverage instead of adding tail minutes per
 * session and capping at an arbitrary hours/day value. Standby compute accounts
 * for replication wakes: a standby target stays awake while replication runs
 * and for the autosuspend tail after the last replicated batch.
 *
 * Quota scopes are explicit. Do not add project limits as if they were account
 * limits: Neon account storage (20 GB) is shared, Supabase egress/storage and
 * active-project limits are organization-wide, Ably limits are per app, and
 * Cloudflare/R2 limits are per account.
 */
import {
  DEFAULT_CAPACITY_ASSUMPTIONS,
  DEFAULT_CAPACITY_LIMITS,
  type CapacityLimits,
} from "./capacity";

export type WorkloadProfile = "light" | "moderate" | "heavy";

export type WorkloadProfileAssumptions = {
  label: string;
  messagesPerDauDay: number;
  sessionsPerDauDay: number;
  averageSessionSeconds: number;
  concurrentShareOfDau: number;
};

export const WORKLOAD_PROFILES: Record<WorkloadProfile, WorkloadProfileAssumptions> = {
  light: {
    label: "light",
    messagesPerDauDay: 5,
    sessionsPerDauDay: 2,
    averageSessionSeconds: 60,
    concurrentShareOfDau: 0.05,
  },
  moderate: {
    label: "moderate",
    messagesPerDauDay: 20,
    sessionsPerDauDay: 4,
    averageSessionSeconds: 150,
    concurrentShareOfDau: 0.08,
  },
  heavy: {
    label: "heavy",
    messagesPerDauDay: 60,
    sessionsPerDauDay: 6,
    averageSessionSeconds: 300,
    concurrentShareOfDau: 0.12,
  },
};

export const NEON_FIXED_SUSPEND_SECONDS = 300;
export const NEON_COLD_START_SECONDS_PER_WAKE = 2;
export const DEFAULT_RESERVE_FRACTION = 0.25;
export const DEFAULT_BASE_STORAGE_ESTIMATE_GB = 0.25;
export const DEFAULT_ACTIVITY_WINDOW_HOURS_PER_DAY = 16;
export const DEFAULT_STANDBY_REPLICATION_INTERVAL_SECONDS = 60;
export const DEFAULT_FORECAST_HORIZON_DAYS = 30;

/** Official free-plan limits and their quota scopes (checked 2026-12-22). */
export const PROVIDER_QUOTA_BOUNDARIES = {
  neon: {
    project: {
      computeCuHoursPerMonth: 100,
      storageGb: 1,
      publicTransferGbPerMonth: 5,
      branches: 10,
    },
    account: {
      storageGb: 20,
      projects: 100,
    },
  },
  supabase: {
    project: {
      concurrentRealtimeConnections: 200,
      realtimeMessagesPerMonth: 2_000_000,
      databaseStorageGb: 0.5,
    },
    organization: {
      egressGbPerMonth: 5,
      storageGb: 1,
      activeProjects: 2,
    },
  },
  ably: {
    app: {
      monthlyActiveUsers: 500,
      concurrentConnections: 500,
      concurrentChannels: 500,
      realtimeMessagesPerMonth: 6_000_000,
      messageRatePerSecond: 500,
    },
  },
  cloudflare: {
    account: {
      workerRequestsPerDay: 100_000,
      durableObjectRequestsPerDay: 100_000,
      durableObjectRowsReadPerDay: 5_000_000,
      durableObjectRowsWrittenPerDay: 100_000,
      durableObjectDurationGbSecondsPerDay: 13_000,
      durableObjectSqliteStorageGb: 5,
    },
  },
  r2: {
    account: { storageGb: 10 },
  },
  livekit: {
    freeUserPool: {
      webrtcParticipantMinutesPerMonth: 5_000,
      concurrentParticipants: 100,
      downstreamGbPerMonth: 50,
    },
  },
} as const;

export type NodeComputeForecast = {
  role: "writer" | "standby";
  activeHoursPerDay: number;
  computeCuHoursMonth: number;
  budgetCuHoursMonth: number;
  safeBudgetCuHoursMonth: number;
  reserveCuHours: number;
  remainingHardCapCuHours: number;
  remainingSafeBudgetCuHours: number;
  utilization: number;
  safeUtilization: number;
  hardCapExhausted: boolean;
  safeBudgetExhausted: boolean;
  hardCapExhaustionDay: number | null;
  safeBudgetExhaustionDay: number | null;
  hardCapExhaustionDate: string | null;
  safeBudgetExhaustionDate: string | null;
};

export type StorageForecast = {
  limitGb: number;
  safeBudgetGb: number;
  baseStorageGb: number;
  growthGbMonth: number;
  at30DaysGb: number;
  remainingHardCapAt30DaysGb: number;
  remainingSafeBudgetAt30DaysGb: number;
  safeBudgetExhaustionDay: number | null;
  safeBudgetExhaustionDate: string | null;
  hardCapExhaustionDay: number | null;
  hardCapExhaustionDate: string | null;
};

export type ClusterForecast = {
  nodes: number;
  writerNodes: number;
  standbyNodes: number;
  writerNode: NodeComputeForecast;
  standbyNode: NodeComputeForecast;
  writerComputeCuHoursMonth: number;
  standbyComputeCuHoursMonth: number;
  computeCuHoursMonth: number;
  computeBudgetCuHoursMonth: number;
  safeBudgetCuHoursMonth: number;
  hardCapExhausted: boolean;
  safeBudgetExhausted: boolean;
  hardCapExhaustionDay: number | null;
  safeBudgetExhaustionDay: number | null;
  hardCapExhaustionDate: string | null;
  safeBudgetExhaustionDate: string | null;
  storage: {
    perProjectGrowthGbMonth: number;
    perProjectHardCapExhaustionDay: number | null;
    perProjectSafeBudgetExhaustionDay: number | null;
    accountGrowthGbMonth: number;
    accountStorageLimitGb: number;
    accountHardCapExhaustionDay: number | null;
  };
};

export type DauCapacityForecast = {
  dau: number;
  workload: WorkloadProfile;
  messagesPerDay: number;
  messagesPerMonth: number;
  wakeEventsPerDay: number;
  activityWindowHoursPerDay: number;
  activeHoursPerDay: number;
  standbyActiveHoursPerDay: number;
  activeHoursPerMonth: number;
  perNodeComputeCuHoursMonth: number;
  standbyReplicationComputeCuHoursMonth: number;
  standbyIdleComputeCuHoursMonth: number;
  clusterComputeCuHoursMonthIfBothActive: number;
  computeBudgetPerNodeCuHoursMonth: number;
  reserveFraction: number;
  reserveCuHours: number;
  safeBudgetPerNodeCuHoursMonth: number;
  remainingHardCapPerNodeCuHours: number;
  remainingReservePerNodeCuHours: number;
  reserveExhausted: boolean;
  hardCapExhausted: boolean;
  safeBudgetExhausted: boolean;
  /** Hard-cap exhaustion day (continuous, 1 decimal) or null when beyond the horizon. */
  exhaustionDay: number | null;
  /** Safe-budget exhaustion day (continuous, 1 decimal) or null when beyond the horizon. */
  safeExhaustionDay: number | null;
  exhaustionDate: string | null;
  safeExhaustionDate: string | null;
  hardCapExhaustionDay: number | null;
  safeBudgetExhaustionDay: number | null;
  hardCapExhaustionDate: string | null;
  safeBudgetExhaustionDate: string | null;
  storageGrowthGbPerNodeMonth: number;
  storageAt30DaysGbPerNode: number;
  storageRemainingGbPerNodeAt30Days: number;
  storageRemainingSafeGbPerNodeAt30Days: number;
  storageLimitGbPerNode: number;
  storageSafeBudgetGbPerNode: number;
  storageSafeBudgetExhaustionDay: number | null;
  storageSafeBudgetExhaustionDate: string | null;
  storageHardCapExhaustionDay: number | null;
  storageHardCapExhaustionDate: string | null;
  storageDaysToFull: number | null;
  storageExhaustionDay: number | null;
  storageExhaustionDate: string | null;
  perNode: {
    writer: NodeComputeForecast;
    standby: NodeComputeForecast;
    storage: StorageForecast;
  };
  cluster: ClusterForecast;
  peakConcurrent: number;
  bottlenecks: string[];
  freeMitigations: string[];
  allocationTriggers: string[];
  noAdditionalFreeCapacityConditions: string[];
};

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function isoAfterDays(periodStart: Date, days: number): string {
  return new Date(periodStart.getTime() + days * 86_400_000).toISOString();
}

function exhaustionDayFor(
  monthlyCuHours: number,
  budgetCuHours: number,
  horizonDays: number,
): number | null {
  if (monthlyCuHours <= 0 || budgetCuHours <= 0) return null;
  const day = (budgetCuHours / monthlyCuHours) * 30;
  return day <= horizonDays ? round(day, 1) : null;
}

function thresholdDayFor(
  thresholdGb: number,
  baseGb: number,
  growthGbMonth: number,
  horizonDays: number,
): number | null {
  if (baseGb >= thresholdGb) return 0;
  if (growthGbMonth <= 0) return null;
  const day = ((thresholdGb - baseGb) / growthGbMonth) * 30;
  return day <= horizonDays ? round(day, 1) : null;
}

type AwakeModel = {
  activeHoursPerDay: number;
  wakeEventsPerDay: number;
};

/**
 * Expected Neon awake hours/day for a Poisson stream of session wakes inside a
 * diurnal activity window. Each wake covers sessionSeconds + autosuspend tail;
 * overlapping coverage counts once. Cold start time is charged only for new
 * awake periods after an idle gap.
 */
function writerAwakeModel(input: {
  sessionsPerDay: number;
  averageSessionSeconds: number;
  activityWindowHoursPerDay: number;
  suspendSeconds: number;
  coldStartSecondsPerWake: number;
}): AwakeModel {
  const windowHours = Math.max(1, Math.min(24, input.activityWindowHoursPerDay));
  const coverageHours =
    Math.max(0, input.averageSessionSeconds + input.suspendSeconds) / 3600;
  const ratePerHour = input.sessionsPerDay / windowHours;
  const awakeFraction = ratePerHour > 0 ? 1 - Math.exp(-ratePerHour * coverageHours) : 0;
  const suspendPeriodsPerDay =
    ratePerHour > 0 ? input.sessionsPerDay * Math.exp(-ratePerHour * coverageHours) : 0;
  const coldStartHours = (suspendPeriodsPerDay * input.coldStartSecondsPerWake) / 3600;
  const activeHours = Math.min(24, windowHours * awakeFraction + coldStartHours);
  return { activeHoursPerDay: activeHours, wakeEventsPerDay: input.sessionsPerDay };
}

/**
 * Standby replication compute. Replication runs while the writer has changes
 * and wakes the standby. When the replication interval is shorter than the
 * autosuspend tail the standby stays awake for the writer's active periods and
 * one final tail. Longer intervals lower duty cycle; idle gaps keep it asleep.
 */
function standbyAwakeHours(input: {
  writerActiveHoursPerDay: number;
  replicationIntervalSeconds: number;
  suspendSeconds: number;
}): number {
  if (input.writerActiveHoursPerDay <= 0) return 0;
  const interval = Math.max(1, input.replicationIntervalSeconds);
  const duty = Math.min(1, input.suspendSeconds / interval);
  const tailHours = input.suspendSeconds / 3600;
  return Math.min(24, input.writerActiveHoursPerDay * duty + tailHours);
}

function buildNodeCompute(input: {
  role: "writer" | "standby";
  activeHoursPerDay: number;
  averageActiveCu: number;
  budgetCuHoursMonth: number;
  reserveFraction: number;
  periodStart: Date;
  horizonDays: number;
}): NodeComputeForecast {
  const computeCuHoursMonth = input.averageActiveCu * input.activeHoursPerDay * 30;
  const safeBudget = input.budgetCuHoursMonth * (1 - input.reserveFraction);
  const reserve = input.budgetCuHoursMonth - safeBudget;
  const hardCapExhaustionDay = exhaustionDayFor(
    computeCuHoursMonth,
    input.budgetCuHoursMonth,
    input.horizonDays,
  );
  const safeBudgetExhaustionDay = exhaustionDayFor(
    computeCuHoursMonth,
    safeBudget,
    input.horizonDays,
  );
  return {
    role: input.role,
    activeHoursPerDay: round(input.activeHoursPerDay, 2),
    computeCuHoursMonth: round(computeCuHoursMonth, 2),
    budgetCuHoursMonth: input.budgetCuHoursMonth,
    safeBudgetCuHoursMonth: round(safeBudget, 2),
    reserveCuHours: round(reserve, 2),
    remainingHardCapCuHours: round(input.budgetCuHoursMonth - computeCuHoursMonth, 2),
    remainingSafeBudgetCuHours: round(safeBudget - computeCuHoursMonth, 2),
    utilization: round(computeCuHoursMonth / input.budgetCuHoursMonth, 3),
    safeUtilization: round(computeCuHoursMonth / safeBudget, 3),
    hardCapExhausted: computeCuHoursMonth > input.budgetCuHoursMonth,
    safeBudgetExhausted: computeCuHoursMonth > safeBudget,
    hardCapExhaustionDay,
    safeBudgetExhaustionDay,
    hardCapExhaustionDate:
      hardCapExhaustionDay === null
        ? null
        : isoAfterDays(input.periodStart, hardCapExhaustionDay),
    safeBudgetExhaustionDate:
      safeBudgetExhaustionDay === null
        ? null
        : isoAfterDays(input.periodStart, safeBudgetExhaustionDay),
  };
}

function buildStorageForecast(input: {
  limitGb: number;
  baseGb: number;
  growthGbMonth: number;
  reserveFraction: number;
  periodStart: Date;
  horizonDays: number;
}): StorageForecast {
  const safeBudgetGb = input.limitGb * (1 - input.reserveFraction);
  const at30 = input.baseGb + input.growthGbMonth;
  const safeDay = thresholdDayFor(
    safeBudgetGb,
    input.baseGb,
    input.growthGbMonth,
    input.horizonDays,
  );
  const hardDay = thresholdDayFor(
    input.limitGb,
    input.baseGb,
    input.growthGbMonth,
    input.horizonDays,
  );
  return {
    limitGb: input.limitGb,
    safeBudgetGb: round(safeBudgetGb, 4),
    baseStorageGb: input.baseGb,
    growthGbMonth: round(input.growthGbMonth, 4),
    at30DaysGb: round(at30, 4),
    remainingHardCapAt30DaysGb: round(input.limitGb - at30, 4),
    remainingSafeBudgetAt30DaysGb: round(safeBudgetGb - at30, 4),
    safeBudgetExhaustionDay: safeDay,
    safeBudgetExhaustionDate:
      safeDay === null ? null : isoAfterDays(input.periodStart, safeDay),
    hardCapExhaustionDay: hardDay,
    hardCapExhaustionDate:
      hardDay === null ? null : isoAfterDays(input.periodStart, hardDay),
  };
}

export function estimateDauForecast(input: {
  dau: number;
  workload: WorkloadProfile;
  limits?: CapacityLimits;
  periodStart?: Date;
  dbBytesPerMessage?: number;
  baseStorageEstimateGb?: number;
  reserveFraction?: number;
  averageActiveCu?: number;
  activityWindowHoursPerDay?: number;
  standbyReplicationIntervalSeconds?: number;
  clusterNodes?: number;
  writerNodes?: number;
  horizonDays?: number;
  storageLimitGbPerProject?: number;
  accountStorageLimitGb?: number;
}): DauCapacityForecast {
  const limits = input.limits ?? DEFAULT_CAPACITY_LIMITS;
  const profile = WORKLOAD_PROFILES[input.workload];
  const dau = Math.max(1, input.dau);
  const dbBytes =
    input.dbBytesPerMessage ?? DEFAULT_CAPACITY_ASSUMPTIONS.dbBytesPerMessage;
  const baseStorage = input.baseStorageEstimateGb ?? DEFAULT_BASE_STORAGE_ESTIMATE_GB;
  const reserveFraction = input.reserveFraction ?? DEFAULT_RESERVE_FRACTION;
  const periodStart =
    input.periodStart ??
    new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const horizonDays = input.horizonDays ?? DEFAULT_FORECAST_HORIZON_DAYS;
  const averageActiveCu = input.averageActiveCu ?? limits.averageActiveCu;
  // Neon Free is 1 GB per project. Do not inherit the legacy 0.5 GB default.
  const storageLimit =
    input.storageLimitGbPerProject ?? PROVIDER_QUOTA_BOUNDARIES.neon.project.storageGb;
  const accountStorageLimit =
    input.accountStorageLimitGb ?? PROVIDER_QUOTA_BOUNDARIES.neon.account.storageGb;
  const budget = limits.neonComputeHoursPerProjectMonth;
  const safeBudget = budget * (1 - reserveFraction);
  const activityWindowHoursPerDay = Math.max(
    1,
    Math.min(
      24,
      input.activityWindowHoursPerDay ?? DEFAULT_ACTIVITY_WINDOW_HOURS_PER_DAY,
    ),
  );
  const replicationInterval = Math.max(
    1,
    input.standbyReplicationIntervalSeconds ??
      DEFAULT_STANDBY_REPLICATION_INTERVAL_SECONDS,
  );

  const messagesPerDay = dau * profile.messagesPerDauDay;
  const messagesPerMonth = messagesPerDay * 30;
  const wakeEventsPerDay = dau * profile.sessionsPerDauDay;
  const storageGrowthGb = (messagesPerMonth * dbBytes) / 1024 ** 3;
  const peakConcurrent = Math.ceil(dau * profile.concurrentShareOfDau);

  // Full workload on one writer node: this is the per-node answer.
  const writerModel = writerAwakeModel({
    sessionsPerDay: wakeEventsPerDay,
    averageSessionSeconds: profile.averageSessionSeconds,
    activityWindowHoursPerDay,
    suspendSeconds: NEON_FIXED_SUSPEND_SECONDS,
    coldStartSecondsPerWake: NEON_COLD_START_SECONDS_PER_WAKE,
  });
  const writerNode = buildNodeCompute({
    role: "writer",
    activeHoursPerDay: writerModel.activeHoursPerDay,
    averageActiveCu,
    budgetCuHoursMonth: budget,
    reserveFraction,
    periodStart,
    horizonDays,
  });

  // Standby copy of the same workload (one designated replication target).
  const standbyHours = standbyAwakeHours({
    writerActiveHoursPerDay: writerModel.activeHoursPerDay,
    replicationIntervalSeconds: replicationInterval,
    suspendSeconds: NEON_FIXED_SUSPEND_SECONDS,
  });
  const standbyNode = buildNodeCompute({
    role: "standby",
    activeHoursPerDay: standbyHours,
    averageActiveCu,
    budgetCuHoursMonth: budget,
    reserveFraction,
    periodStart,
    horizonDays,
  });

  const storage = buildStorageForecast({
    limitGb: storageLimit,
    baseGb: baseStorage,
    growthGbMonth: storageGrowthGb,
    reserveFraction,
    periodStart,
    horizonDays,
  });

  // Cluster aggregate: writer nodes + standby nodes each own a project budget.
  const clusterNodes = Math.max(1, Math.floor(input.clusterNodes ?? 2));
  const writerNodes = Math.max(
    1,
    Math.min(clusterNodes, Math.floor(input.writerNodes ?? 1)),
  );
  const standbyNodes = clusterNodes - writerNodes;
  const perWriterDau = dau / writerNodes;
  const clusterWriterModel = writerAwakeModel({
    sessionsPerDay: perWriterDau * profile.sessionsPerDauDay,
    averageSessionSeconds: profile.averageSessionSeconds,
    activityWindowHoursPerDay,
    suspendSeconds: NEON_FIXED_SUSPEND_SECONDS,
    coldStartSecondsPerWake: NEON_COLD_START_SECONDS_PER_WAKE,
  });
  const clusterWriterNode = buildNodeCompute({
    role: "writer",
    activeHoursPerDay: clusterWriterModel.activeHoursPerDay,
    averageActiveCu,
    budgetCuHoursMonth: budget,
    reserveFraction,
    periodStart,
    horizonDays,
  });
  const clusterStandbyHours = standbyAwakeHours({
    writerActiveHoursPerDay: clusterWriterModel.activeHoursPerDay,
    replicationIntervalSeconds: replicationInterval,
    suspendSeconds: NEON_FIXED_SUSPEND_SECONDS,
  });
  const clusterStandbyNode = buildNodeCompute({
    role: "standby",
    activeHoursPerDay: clusterStandbyHours,
    averageActiveCu,
    budgetCuHoursMonth: budget,
    reserveFraction,
    periodStart,
    horizonDays,
  });
  const writerComputeTotal = clusterWriterNode.computeCuHoursMonth * writerNodes;
  const standbyComputeTotal = clusterStandbyNode.computeCuHoursMonth * standbyNodes;
  const clusterCompute = writerComputeTotal + standbyComputeTotal;
  const clusterBudget = budget * clusterNodes;
  const clusterSafeBudget = safeBudget * clusterNodes;
  const clusterHardDay = exhaustionDayFor(clusterCompute, clusterBudget, horizonDays);
  const clusterSafeDay = exhaustionDayFor(clusterCompute, clusterSafeBudget, horizonDays);
  const perProjectClusterGrowth = storageGrowthGb / writerNodes;
  // Writer projects hold their own partition share; standby projects hold one
  // replicated copy per assigned writer share. Account storage is shared 20 GB.
  const accountClusterGrowth = perProjectClusterGrowth * (writerNodes + standbyNodes);

  const perNodeFlatHardDay = writerNode.hardCapExhaustionDay;
  const remainingReserve = Math.max(0, writerNode.remainingSafeBudgetCuHours);

  const bottlenecks: string[] = [];
  if (writerNode.hardCapExhausted || standbyNode.hardCapExhausted) {
    bottlenecks.push("neon_compute_hard_cap");
  } else if (
    writerNode.utilization >= 0.9 ||
    (standbyNodes > 0 && standbyNode.utilization >= 0.9)
  ) {
    bottlenecks.push("neon_compute_emergency_threshold");
  } else if (
    writerNode.safeBudgetExhausted ||
    (standbyNodes > 0 && standbyNode.safeBudgetExhausted)
  ) {
    bottlenecks.push("neon_compute_safe_budget_exhausted");
  } else if (
    writerNode.utilization >= 0.7 ||
    (standbyNodes > 0 && standbyNode.utilization >= 0.7)
  ) {
    bottlenecks.push("neon_compute_prefer_other");
  }
  if (standbyNodes > 0 && standbyNode.computeCuHoursMonth > 0) {
    if (standbyNode.hardCapExhausted)
      bottlenecks.push("neon_standby_replication_hard_cap");
    else if (standbyNode.safeBudgetExhausted) {
      bottlenecks.push("neon_standby_replication_safe_budget_exhausted");
    }
  }
  if (storage.hardCapExhaustionDay !== null) {
    bottlenecks.push("neon_storage_full_within_month");
  }
  if (storage.safeBudgetExhaustionDay !== null) {
    bottlenecks.push("neon_storage_safe_budget_exhausted");
  }
  if (storage.at30DaysGb >= 0.8 * storage.limitGb) {
    bottlenecks.push("neon_storage_80_percent");
  }
  if (clusterHardDay !== null || clusterSafeDay !== null) {
    bottlenecks.push("neon_cluster_compute_exhaustion");
  }
  if (writerNodes > 1 && standbyNodes > 0) {
    bottlenecks.push("neon_cluster_more_projects_than_standbys");
  }

  const freeMitigations: string[] = [];
  if (writerModel.activeHoursPerDay > 8) {
    freeMitigations.push(
      "Shorten idle wake windows with 5-minute autosuspend (do not add keep-alives or continuous polling).",
    );
  }
  if (writerNode.safeBudgetExhausted || standbyNode.safeBudgetExhausted) {
    freeMitigations.push(
      "Move new conversation partitions to another eligible free Neon project before the 75% safe threshold.",
    );
    freeMitigations.push(
      "Batch replication into fewer, larger intervals during active windows so standby commits fewer wake periods; never run idle polling or keep-alives.",
    );
    freeMitigations.push(
      "Batch outbox/quota/maintenance work so it runs during existing user wake windows instead of creating new ones.",
    );
  }
  if (storage.at30DaysGb > 0.6 * storage.limitGb) {
    freeMitigations.push(
      "Archive cold message payloads/media to R2 and keep only metadata/hot conversations in Neon; migrate old partitions.",
    );
  }
  freeMitigations.push(
    "Keep standby projects suspended when idle; prune replication capture rows after target ack.",
  );

  const allocationTriggers = [
    "warn at 60 CU-h/project/month (60%): prefer other eligible nodes for new work.",
    "prefer-other at 70 CU-h (70%): route new allocations away while keeping existing assignments.",
    "decline new non-essential work at 75 CU-h (75%): stop new placements on the node.",
    "drain/migrate at 80 CU-h (80%): planned transfer to another verified node.",
    "emergency stop at 90 CU-h (90%): block new sends/allocation; finish only existing work.",
    "hard cap at 100 CU-h (100%): compute unavailable until reset; never treat as capacity.",
    "storage warning at 0.6 GB, migrate at 0.7 GB, hard stop at 0.9 GB of the 1 GB project limit.",
  ];

  const noAdditionalFreeCapacityConditions = [
    "Every eligible Neon project/account has less than the safe remaining budget for the next active window.",
    "The organization-level 20 GB storage cap, or 100-project cap, would be crossed by adding a project.",
    "A registered project is unverified, unhealthy, unapproved, idle/unknown usage, or has no quota admission.",
    "Provider terms forbid creating/using another free account or project for this workload.",
    "No operator is available to perform the required manual fenced drain/transfer before the threshold.",
    "A node is quarantined or draining; do not count its quota as usable capacity.",
    "Standby replication compute would exceed its project safe/hard budget without a second standby budget.",
  ];

  return {
    dau,
    workload: input.workload,
    messagesPerDay,
    messagesPerMonth,
    wakeEventsPerDay,
    activityWindowHoursPerDay,
    activeHoursPerDay: round(writerModel.activeHoursPerDay, 2),
    standbyActiveHoursPerDay: round(standbyHours, 2),
    activeHoursPerMonth: round(writerModel.activeHoursPerDay * 30, 1),
    perNodeComputeCuHoursMonth: writerNode.computeCuHoursMonth,
    standbyReplicationComputeCuHoursMonth: standbyNode.computeCuHoursMonth,
    standbyIdleComputeCuHoursMonth: 0,
    clusterComputeCuHoursMonthIfBothActive: round(
      writerNode.computeCuHoursMonth + standbyNode.computeCuHoursMonth,
      2,
    ),
    computeBudgetPerNodeCuHoursMonth: budget,
    reserveFraction,
    reserveCuHours: round(budget * reserveFraction, 2),
    safeBudgetPerNodeCuHoursMonth: round(safeBudget, 2),
    remainingHardCapPerNodeCuHours: writerNode.remainingHardCapCuHours,
    remainingReservePerNodeCuHours: round(remainingReserve, 2),
    reserveExhausted: writerNode.safeBudgetExhausted,
    hardCapExhausted: writerNode.hardCapExhausted,
    safeBudgetExhausted: writerNode.safeBudgetExhausted,
    exhaustionDay: perNodeFlatHardDay,
    safeExhaustionDay: writerNode.safeBudgetExhaustionDay,
    exhaustionDate: writerNode.hardCapExhaustionDate,
    safeExhaustionDate: writerNode.safeBudgetExhaustionDate,
    hardCapExhaustionDay: writerNode.hardCapExhaustionDay,
    safeBudgetExhaustionDay: writerNode.safeBudgetExhaustionDay,
    hardCapExhaustionDate: writerNode.hardCapExhaustionDate,
    safeBudgetExhaustionDate: writerNode.safeBudgetExhaustionDate,
    storageGrowthGbPerNodeMonth: storage.growthGbMonth,
    storageAt30DaysGbPerNode: storage.at30DaysGb,
    storageRemainingGbPerNodeAt30Days: storage.remainingHardCapAt30DaysGb,
    storageRemainingSafeGbPerNodeAt30Days: storage.remainingSafeBudgetAt30DaysGb,
    storageLimitGbPerNode: storage.limitGb,
    storageSafeBudgetGbPerNode: storage.safeBudgetGb,
    storageSafeBudgetExhaustionDay: storage.safeBudgetExhaustionDay,
    storageSafeBudgetExhaustionDate: storage.safeBudgetExhaustionDate,
    storageHardCapExhaustionDay: storage.hardCapExhaustionDay,
    storageHardCapExhaustionDate: storage.hardCapExhaustionDate,
    storageDaysToFull: storage.hardCapExhaustionDay,
    storageExhaustionDay: storage.hardCapExhaustionDay,
    storageExhaustionDate: storage.hardCapExhaustionDate,
    perNode: { writer: writerNode, standby: standbyNode, storage },
    cluster: {
      nodes: clusterNodes,
      writerNodes,
      standbyNodes,
      writerNode: clusterWriterNode,
      standbyNode: clusterStandbyNode,
      writerComputeCuHoursMonth: round(writerComputeTotal, 2),
      standbyComputeCuHoursMonth: round(standbyComputeTotal, 2),
      computeCuHoursMonth: round(clusterCompute, 2),
      computeBudgetCuHoursMonth: clusterBudget,
      safeBudgetCuHoursMonth: round(clusterSafeBudget, 2),
      hardCapExhausted: clusterCompute > clusterBudget,
      safeBudgetExhausted: clusterCompute > clusterSafeBudget,
      hardCapExhaustionDay: clusterHardDay,
      safeBudgetExhaustionDay: clusterSafeDay,
      hardCapExhaustionDate:
        clusterHardDay === null ? null : isoAfterDays(periodStart, clusterHardDay),
      safeBudgetExhaustionDate:
        clusterSafeDay === null ? null : isoAfterDays(periodStart, clusterSafeDay),
      storage: {
        perProjectGrowthGbMonth: round(perProjectClusterGrowth, 4),
        perProjectHardCapExhaustionDay: thresholdDayFor(
          storageLimit,
          baseStorage,
          perProjectClusterGrowth,
          horizonDays,
        ),
        perProjectSafeBudgetExhaustionDay: thresholdDayFor(
          storageLimit * (1 - reserveFraction),
          baseStorage,
          perProjectClusterGrowth,
          horizonDays,
        ),
        accountGrowthGbMonth: round(accountClusterGrowth, 4),
        accountStorageLimitGb: accountStorageLimit,
        accountHardCapExhaustionDay: thresholdDayFor(
          accountStorageLimit,
          baseStorage * clusterNodes,
          accountClusterGrowth,
          horizonDays,
        ),
      },
    },
    peakConcurrent,
    bottlenecks,
    freeMitigations,
    allocationTriggers,
    noAdditionalFreeCapacityConditions,
  };
}

export function dauCapacityForecast(
  input: {
    periodStart?: Date;
    limits?: CapacityLimits;
    reserveFraction?: number;
    activityWindowHoursPerDay?: number;
    standbyReplicationIntervalSeconds?: number;
    clusterNodes?: number;
    writerNodes?: number;
    horizonDays?: number;
    storageLimitGbPerProject?: number;
    accountStorageLimitGb?: number;
    baseStorageEstimateGb?: number;
    averageActiveCu?: number;
  } = {},
): DauCapacityForecast[] {
  const rows: DauCapacityForecast[] = [];
  for (const dau of [10, 25, 50, 100, 250, 500]) {
    for (const workload of ["light", "moderate", "heavy"] as const) {
      rows.push(estimateDauForecast({ dau, workload, ...input }));
    }
  }
  return rows;
}
