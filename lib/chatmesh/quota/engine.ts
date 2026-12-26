/**
 * Quota engine: pure forecasting and admission decisions.
 *
 * No provider calls and no I/O here. Callers feed measured samples (dashboard,
 * meter or estimate) and get a decision. Unknown usage is never treated as
 * zero: it produces an unknown assessment that blocks new allocations.
 *
 * Configurable threshold defaults (per requirement):
 *   warning 60%, prefer other provider 70%, stop new non-essential 75%,
 *   drain eligible sessions 80%, emergency stop 90%; 20% reserve (adjustable
 *   to 30% with CHAT_QUOTA_RESERVE_FRACTION or an explicit override).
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

export type QuotaSource = "dashboard" | "meter" | "estimate" | "unknown";

export type QuotaMetricKind = "cumulative" | "peak" | "current" | "estimated";

export type QuotaSample = {
  dimension: string;
  limit: number;
  /** NULL means unknown usage, never zero. */
  used: number | null;
  reserved: number;
  source: QuotaSource;
  measuredAt: string;
  resetsAt: string | null;
  unknown?: boolean;
  confidence?: number | null;
  metricKind?: QuotaMetricKind;
  /** Reconciliation / provider-response context shown with the assessment. */
  notes?: string | null;
  /** Previous sample for the same dimension, used for burn-rate forecasts. */
  previous?: { used: number | null; measuredAt: string } | null;
};

export type AdmissionLevel = "allow" | "warn" | "decline" | "drain" | "stop";

export type QuotaAssessment = {
  dimension: string;
  usableRemaining: number | null;
  usageRatio: number | null;
  forecastDays: number | null;
  estimatedExhaustion: string | null;
  level: AdmissionLevel;
  stale: boolean;
  unknown: boolean;
  preferOther: boolean;
  confidence: number | null;
  metricKind: QuotaMetricKind;
  notes?: string | null;
};

export type QuotaThresholds = {
  warn: number;
  preferOther: number;
  decline: number;
  drain: number;
  stop: number;
  emergencyReserveFraction: number;
  staleAfterMs: number;
  /** Conservative floor when no burn rate has been observed yet. */
  minDailyBurnFraction: number;
};

export const QUOTA_THRESHOLDS: QuotaThresholds = {
  warn: 0.6,
  preferOther: 0.7,
  decline: 0.75,
  drain: 0.8,
  stop: 0.9,
  emergencyReserveFraction: 0.2,
  staleAfterMs: 30 * 60 * 1000,
  minDailyBurnFraction: 0.005,
};

/** Env-tunable thresholds with safe bounds (reserve stays within 20–30%). */
export function resolveQuotaThresholds(
  env: Record<string, string | undefined> = process.env,
): QuotaThresholds {
  const num = (name: string, fallback: number, min: number, max: number) => {
    const raw = env[name];
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  };
  const reserve = num(
    "CHAT_QUOTA_RESERVE_FRACTION",
    QUOTA_THRESHOLDS.emergencyReserveFraction,
    0.2,
    0.3,
  );
  return {
    ...QUOTA_THRESHOLDS,
    warn: num("CHAT_QUOTA_WARN_RATIO", QUOTA_THRESHOLDS.warn, 0.4, 0.8),
    preferOther: num("CHAT_QUOTA_PREFER_RATIO", QUOTA_THRESHOLDS.preferOther, 0.5, 0.85),
    decline: num("CHAT_QUOTA_DECLINE_RATIO", QUOTA_THRESHOLDS.decline, 0.6, 0.9),
    drain: num("CHAT_QUOTA_DRAIN_RATIO", QUOTA_THRESHOLDS.drain, 0.7, 0.95),
    stop: num("CHAT_QUOTA_STOP_RATIO", QUOTA_THRESHOLDS.stop, 0.8, 1),
    emergencyReserveFraction: reserve,
    staleAfterMs: num(
      "CHAT_QUOTA_STALE_MS",
      QUOTA_THRESHOLDS.staleAfterMs,
      60_000,
      86_400_000,
    ),
  };
}

/** Default reserve (20%, capped so tiny limits still admit something). */
export function emergencyReserve(
  limit: number,
  fraction = QUOTA_THRESHOLDS.emergencyReserveFraction,
): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(limit * fraction, Math.max(0, limit - 1));
}

export function usableRemaining(
  sample: {
    limit: number;
    used: number | null;
    reserved: number;
    unknown?: boolean;
  },
  fraction = QUOTA_THRESHOLDS.emergencyReserveFraction,
): number | null {
  if (sample.unknown || sample.used === null || !Number.isFinite(sample.used))
    return null;
  const reserve = emergencyReserve(sample.limit, fraction);
  return Math.max(0, sample.limit - sample.used - sample.reserved - reserve);
}

/**
 * Days until the usable budget is consumed. A conservative floor is applied so
 * a quiet period never produces an infinite forecast.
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
  thresholds: QuotaThresholds = resolveQuotaThresholds(),
): QuotaAssessment {
  const metricKind: QuotaMetricKind = sample.metricKind ?? "cumulative";
  const confidence =
    typeof sample.confidence === "number" && Number.isFinite(sample.confidence)
      ? sample.confidence
      : sample.source === "dashboard" || sample.source === "meter"
        ? 0.9
        : sample.source === "unknown"
          ? 0
          : 0.4;
  const measured = Date.parse(sample.measuredAt);
  const stale =
    !Number.isFinite(measured) ||
    now.getTime() - measured > thresholds.staleAfterMs ||
    measured - now.getTime() > 5 * 60_000;
  const unknown =
    sample.unknown === true ||
    sample.source === "unknown" ||
    sample.used === null ||
    !Number.isFinite(sample.used) ||
    sample.used < 0 ||
    !Number.isFinite(sample.limit) ||
    sample.limit <= 0;

  if (unknown) {
    return {
      dimension: sample.dimension,
      usableRemaining: null,
      usageRatio: null,
      forecastDays: null,
      estimatedExhaustion: null,
      level: "stop",
      stale,
      unknown: true,
      preferOther: false,
      confidence: 0,
      metricKind,
      notes: sample.notes ?? null,
    };
  }

  const used = sample.used as number;
  const ratio = used / sample.limit;
  const remaining = usableRemaining(
    { limit: sample.limit, used, reserved: sample.reserved, unknown: false },
    thresholds.emergencyReserveFraction,
  )!;

  let dailyBurn = NaN;
  if (
    sample.previous &&
    sample.previous.used !== null &&
    Number.isFinite(sample.previous.used)
  ) {
    const prevAt = Date.parse(sample.previous.measuredAt);
    const elapsedMs = measured - prevAt;
    if (Number.isFinite(prevAt) && elapsedMs > 0) {
      const delta = used - sample.previous.used;
      if (delta >= 0) dailyBurn = delta / (elapsedMs / 86_400_000);
      else dailyBurn = 0;
    }
  }
  if (!Number.isFinite(dailyBurn)) {
    const sinceMeasureMs = Number.isFinite(measured)
      ? Math.max(0, now.getTime() - measured)
      : 0;
    const fallbackBurn = sinceMeasureMs > 0 ? used / (sinceMeasureMs / 86_400_000) : NaN;
    dailyBurn = Number.isFinite(fallbackBurn) && fallbackBurn > 0 ? fallbackBurn : used;
  }

  const days = forecastDays({
    usableRemaining: remaining,
    dailyBurn,
    limit: sample.limit,
  });

  let level: AdmissionLevel = "allow";
  let preferOther = false;
  if (stale || ratio >= thresholds.stop) level = "stop";
  else if (ratio >= thresholds.drain) level = "drain";
  else if (ratio >= thresholds.decline) level = "decline";
  else if (ratio >= thresholds.preferOther) {
    level = "warn";
    preferOther = true;
  } else if (ratio >= thresholds.warn) level = "warn";

  // Estimates are pessimistic but never fabricated as measured values.
  if (sample.source === "estimate" && level === "allow" && ratio >= 0.5) {
    level = "warn";
  }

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
    unknown: false,
    preferOther,
    confidence,
    metricKind,
    notes: sample.notes ?? null,
  };
}

const LEVEL_ORDER: AdmissionLevel[] = ["allow", "warn", "decline", "drain", "stop"];

/** Combines per-dimension assessments: the worst dimension wins. */
export function combineAdmission(assessments: QuotaAssessment[]): AdmissionLevel {
  let worst = 0;
  for (const item of assessments) {
    worst = Math.max(worst, LEVEL_ORDER.indexOf(item.level));
  }
  return LEVEL_ORDER[worst] ?? "stop";
}

/** True when any dimension asks new work to prefer a less-utilized provider. */
export function prefersOtherProvider(assessments: QuotaAssessment[]): boolean {
  return assessments.some((item) => item.preferOther && item.level === "warn");
}

/** Numeric admission rank (lower is safer); 9 means not eligible for new work. */
export function admissionRank(level: AdmissionLevel, preferOther = false): number {
  if (level === "allow") return 0;
  if (level === "warn") return preferOther ? 2 : 1;
  return 9;
}

/** Highest usage ratio across dimensions; unknown/stale yields 1. */
export function worstUsageRatio(assessments: QuotaAssessment[]): number {
  let worst = 0;
  for (const item of assessments) {
    if (item.unknown || item.usageRatio === null) {
      worst = 1;
      continue;
    }
    worst = Math.max(worst, item.usageRatio);
  }
  return worst;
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
