/**
 * Quota engine: pure forecasting and admission decisions.
 *
 * No provider calls and no I/O here. Callers feed measured samples (dashboard,
 * meter or estimate) and get a decision using the spec's thresholds:
 * warn ~60%, decline new allocations ~75%, drain/guard ~85%, hard stop before
 * the limit, always keeping an emergency reserve.
 */

export type NodeState =
  | "new"
  | "verifying"
  | "healthy"
  | "warning"
  | "draining"
  | "read_only"
  | "quarantined"
  | "retired";

export type QuotaSource = "dashboard" | "meter" | "estimate";

export type QuotaSample = {
  dimension: string;
  limit: number;
  used: number;
  reserved: number;
  source: QuotaSource;
  measuredAt: string;
  resetsAt: string | null;
};

export type AdmissionLevel = "allow" | "warn" | "decline" | "drain" | "stop";

export type QuotaAssessment = {
  dimension: string;
  usableRemaining: number;
  usageRatio: number;
  forecastDays: number | null;
  estimatedExhaustion: string | null;
  level: AdmissionLevel;
  stale: boolean;
};

export const QUOTA_THRESHOLDS = {
  warn: 0.6,
  decline: 0.75,
  drain: 0.85,
  emergencyReserveFraction: 0.2,
  staleAfterMs: 30 * 60 * 1000,
  /** Conservative floor when no burn rate has been observed yet. */
  minDailyBurnFraction: 0.005,
} as const;

/** 20% default reserve, capped so tiny limits still admit something. */
export function emergencyReserve(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(
    limit * QUOTA_THRESHOLDS.emergencyReserveFraction,
    Math.max(0, limit - 1),
  );
}

export function usableRemaining(sample: {
  limit: number;
  used: number;
  reserved: number;
}): number {
  const reserve = emergencyReserve(sample.limit);
  return Math.max(0, sample.limit - sample.used - sample.reserved - reserve);
}

/**
 * Days until the usable budget is consumed. `dailyBurn` must be measured
 * (EWMA of daily consumption); a conservative floor is applied so a quiet
 * period never produces an infinite forecast.
 */
export function forecastDays(input: {
  usableRemaining: number;
  dailyBurn: number;
  limit: number;
}): number {
  if (input.usableRemaining <= 0) return 0;
  const floor = Math.max(0, input.limit) * QUOTA_THRESHOLDS.minDailyBurnFraction;
  const burn = Math.max(input.dailyBurn, floor);
  if (burn <= 0) return Number.POSITIVE_INFINITY;
  return input.usableRemaining / burn;
}

export function assessQuota(
  sample: QuotaSample,
  now: Date = new Date(),
): QuotaAssessment {
  const ratio = sample.limit > 0 ? sample.used / sample.limit : 1;
  const remaining = usableRemaining(sample);
  const measured = Date.parse(sample.measuredAt);
  const stale =
    !Number.isFinite(measured) ||
    now.getTime() - measured > QUOTA_THRESHOLDS.staleAfterMs;

  const sinceMeasureMs = Number.isFinite(measured)
    ? Math.max(0, now.getTime() - measured)
    : 0;
  const dailyBurn =
    sinceMeasureMs > 0 ? sample.used / (sinceMeasureMs / 86_400_000) : NaN;
  // Without a time window, assume the current usage accumulated over one day.
  const burn = Number.isFinite(dailyBurn) && dailyBurn > 0 ? dailyBurn : sample.used;
  const days = forecastDays({
    usableRemaining: remaining,
    dailyBurn: burn,
    limit: sample.limit,
  });

  let level: AdmissionLevel = "allow";
  if (stale || ratio >= 0.95) level = "stop";
  else if (ratio >= QUOTA_THRESHOLDS.drain) level = "drain";
  else if (ratio >= QUOTA_THRESHOLDS.decline) level = "decline";
  else if (ratio >= QUOTA_THRESHOLDS.warn) level = "warn";

  // Stale or unknown telemetry is pessimistic, never optimistic.
  if (sample.source === "estimate" && level === "allow" && ratio >= 0.5) level = "warn";

  return {
    dimension: sample.dimension,
    usableRemaining: remaining,
    usageRatio: ratio,
    forecastDays: Number.isFinite(days) ? days : null,
    estimatedExhaustion: Number.isFinite(days)
      ? new Date(now.getTime() + days * 86_400_000).toISOString()
      : null,
    level,
    stale,
  };
}

/** Combines per-dimension assessments: the worst dimension wins. */
export function combineAdmission(assessments: QuotaAssessment[]): AdmissionLevel {
  const order: AdmissionLevel[] = ["allow", "warn", "decline", "drain", "stop"];
  let worst = 0;
  for (const item of assessments) {
    worst = Math.max(worst, order.indexOf(item.level));
  }
  return order[worst] ?? "stop";
}

/** True only for nodes that may receive new work. */
export function canAdmitNewWork(
  state: NodeState,
  eligible: { ownerApproved: boolean; roles: string[] },
  requiredRole: string,
): boolean {
  if (state !== "healthy" && state !== "warning") return false;
  if (!eligible.ownerApproved) return false;
  return eligible.roles.includes(requiredRole);
}

export const NODE_TRANSITIONS: Record<NodeState, NodeState[]> = {
  new: ["verifying", "retired"],
  verifying: ["healthy", "quarantined", "retired"],
  healthy: ["warning", "draining", "read_only", "quarantined", "retired"],
  warning: ["healthy", "draining", "read_only", "quarantined", "retired"],
  draining: ["healthy", "read_only", "retired", "quarantined"],
  read_only: ["healthy", "draining", "retired", "quarantined"],
  quarantined: ["retired", "verifying"],
  retired: [],
};

export function canTransition(from: NodeState, to: NodeState): boolean {
  return NODE_TRANSITIONS[from]?.includes(to) ?? false;
}
