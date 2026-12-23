/**
 * DAU x workload forecast for the zero-cost Neon free plan.
 *
 * Planning estimates, not provider guarantees. Active hours are calculated
 * from session wake events: each wake keeps Neon compute active for at least
 * the 5-minute fixed suspend window (or the session duration, whichever is
 * longer), capped by a realistic active window across the day, plus a small
 * cold-start allowance per wake. Standby projects are assumed idle/suspended
 * because DatabaseMesh replicates snapshots rather than running a hot standby.
 * If both projects are active at the same time, each accrues its own window.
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
  maxActiveHoursPerDay: number;
  concurrentShareOfDau: number;
};

export const WORKLOAD_PROFILES: Record<WorkloadProfile, WorkloadProfileAssumptions> = {
  light: {
    label: "light",
    messagesPerDauDay: 5,
    sessionsPerDauDay: 2,
    averageSessionSeconds: 60,
    maxActiveHoursPerDay: 8,
    concurrentShareOfDau: 0.05,
  },
  moderate: {
    label: "moderate",
    messagesPerDauDay: 20,
    sessionsPerDauDay: 4,
    averageSessionSeconds: 150,
    maxActiveHoursPerDay: 10,
    concurrentShareOfDau: 0.08,
  },
  heavy: {
    label: "heavy",
    messagesPerDauDay: 60,
    sessionsPerDauDay: 6,
    averageSessionSeconds: 300,
    maxActiveHoursPerDay: 14,
    concurrentShareOfDau: 0.12,
  },
};

export const NEON_FIXED_SUSPEND_SECONDS = 300;
export const NEON_COLD_START_SECONDS_PER_WAKE = 2;
export const DEFAULT_RESERVE_FRACTION = 0.25;
export const DEFAULT_BASE_STORAGE_ESTIMATE_GB = 0.25;

export type DauCapacityForecast = {
  dau: number;
  workload: WorkloadProfile;
  messagesPerDay: number;
  messagesPerMonth: number;
  wakeEventsPerDay: number;
  activeHoursPerDay: number;
  activeHoursPerMonth: number;
  perNodeComputeCuHoursMonth: number;
  standbyIdleComputeCuHoursMonth: number;
  clusterComputeCuHoursMonthIfBothActive: number;
  computeBudgetPerNodeCuHoursMonth: number;
  reserveFraction: number;
  reserveCuHours: number;
  safeBudgetPerNodeCuHoursMonth: number;
  remainingHardCapPerNodeCuHours: number;
  remainingReservePerNodeCuHours: number;
  reserveExhausted: boolean;
  exhaustionDay: number | null;
  safeExhaustionDay: number | null;
  exhaustionDate: string | null;
  safeExhaustionDate: string | null;
  storageGrowthGbPerNodeMonth: number;
  storageAt30DaysGbPerNode: number;
  storageRemainingGbPerNodeAt30Days: number;
  storageDaysToFull: number | null;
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

export function estimateDauForecast(input: {
  dau: number;
  workload: WorkloadProfile;
  limits?: CapacityLimits;
  periodStart?: Date;
  dbBytesPerMessage?: number;
  baseStorageEstimateGb?: number;
  reserveFraction?: number;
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

  const budget = limits.neonComputeHoursPerProjectMonth;
  const storageLimit = limits.neonStorageGbPerProject;
  const activeCu = limits.averageActiveCu;
  const messagesPerDay = dau * profile.messagesPerDauDay;
  const messagesPerMonth = messagesPerDay * 30;
  const wakeEventsPerDay = dau * profile.sessionsPerDauDay;
  const minWakeSeconds = Math.max(
    profile.averageSessionSeconds,
    NEON_FIXED_SUSPEND_SECONDS,
  );
  const rawWakeHours = (wakeEventsPerDay * minWakeSeconds) / 3600;
  const activeHoursPerDay =
    Math.min(profile.maxActiveHoursPerDay, rawWakeHours) +
    (wakeEventsPerDay * NEON_COLD_START_SECONDS_PER_WAKE) / 3600;
  const activeHoursPerMonth = activeHoursPerDay * 30;
  const perNodeCompute = activeCu * activeHoursPerMonth;

  const reserveCuHours = budget * reserveFraction;
  const safeBudget = budget * (1 - reserveFraction);
  const remainingHardCap = budget - perNodeCompute;
  const remainingReserve = reserveCuHours - Math.max(0, perNodeCompute - safeBudget);
  const reserveExhausted = remainingReserve <= 0;
  const exhaustionDay =
    perNodeCompute > 0 ? Math.min(30, Math.floor((budget / perNodeCompute) * 30)) : null;
  const safeExhaustionDay =
    perNodeCompute > 0
      ? Math.min(30, Math.floor((safeBudget / perNodeCompute) * 30))
      : null;
  const exhaustionDate =
    exhaustionDay !== null && exhaustionDay < 30
      ? isoAfterDays(periodStart, exhaustionDay)
      : null;
  const safeExhaustionDate =
    safeExhaustionDay !== null && safeExhaustionDay < 30
      ? isoAfterDays(periodStart, safeExhaustionDay)
      : null;

  const storageGrowthGb = (messagesPerMonth * dbBytes) / 1024 ** 3;
  const storageAt30 = baseStorage + storageGrowthGb;
  const storageRemaining = storageLimit - storageAt30;
  const storageDaysToFull =
    storageGrowthGb > 0 && storageRemaining < 0
      ? ((storageLimit - baseStorage) / storageGrowthGb) * 30
      : null;

  const peakConcurrent = Math.ceil(dau * profile.concurrentShareOfDau);
  const bottlenecks: string[] = [];
  if (perNodeCompute >= budget) bottlenecks.push("neon_compute_hard_cap");
  else if (perNodeCompute >= 0.9 * budget)
    bottlenecks.push("neon_compute_emergency_threshold");
  else if (perNodeCompute > safeBudget)
    bottlenecks.push("neon_compute_reserve_exhausted");
  else if (perNodeCompute >= 0.7 * budget) bottlenecks.push("neon_compute_prefer_other");
  if (storageRemaining < 0) bottlenecks.push("neon_storage_full_within_month");
  else if (storageAt30 >= 0.8 * storageLimit) bottlenecks.push("neon_storage_80_percent");

  const freeMitigations: string[] = [];
  if (activeHoursPerDay > 8) {
    freeMitigations.push(
      "Shorten idle wake windows with 5-minute autosuspend (do not add keep-alives or continuous polling).",
    );
  }
  if (perNodeCompute > safeBudget) {
    freeMitigations.push(
      "Move new conversation partitions to another eligible free Neon project before the 75% safe threshold.",
    );
    freeMitigations.push(
      "Batch outbox/quota/maintenance work so it runs during existing user wake windows instead of creating new ones.",
    );
  }
  if (storageAt30 > 0.6 * storageLimit) {
    freeMitigations.push(
      "Archive cold message payloads/media to R2 and keep only metadata/hot conversations in Neon; migrate old partitions.",
    );
  }
  freeMitigations.push(
    "Keep standby projects suspended; do not run continuous replication, connection pools, health queries or keep-alives against idle Neon projects.",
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
  ];

  return {
    dau,
    workload: input.workload,
    messagesPerDay,
    messagesPerMonth,
    wakeEventsPerDay,
    activeHoursPerDay: round(activeHoursPerDay, 2),
    activeHoursPerMonth: round(activeHoursPerMonth, 1),
    perNodeComputeCuHoursMonth: round(perNodeCompute, 2),
    standbyIdleComputeCuHoursMonth: 0,
    clusterComputeCuHoursMonthIfBothActive: round(perNodeCompute * 2, 2),
    computeBudgetPerNodeCuHoursMonth: budget,
    reserveFraction,
    reserveCuHours: round(reserveCuHours, 2),
    safeBudgetPerNodeCuHoursMonth: round(safeBudget, 2),
    remainingHardCapPerNodeCuHours: round(remainingHardCap, 2),
    remainingReservePerNodeCuHours: round(Math.max(0, remainingReserve), 2),
    reserveExhausted,
    exhaustionDay,
    safeExhaustionDay,
    exhaustionDate,
    safeExhaustionDate,
    storageGrowthGbPerNodeMonth: round(storageGrowthGb, 4),
    storageAt30DaysGbPerNode: round(storageAt30, 4),
    storageRemainingGbPerNodeAt30Days: round(storageRemaining, 4),
    storageDaysToFull: storageDaysToFull === null ? null : round(storageDaysToFull, 1),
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
