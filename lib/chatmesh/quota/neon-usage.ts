/**
 * Neon Free usage reconciliation from project-detail metrics.
 *
 * Neon's billing `consumption_history` endpoint is paid-plan only. The Free
 * plan still exposes project-level `compute_time_seconds`,
 * `active_time_seconds`, `synthetic_storage_size` and the consumption period
 * on `GET /api/v2/projects/{id}`. These are unbilled provider project metrics
 * (source "dashboard"), not an invoice. When a storage metric is missing or
 * zero (observed on all three free projects on 2026-12-22) we keep a
 * conservative planning estimate and say so explicitly; it is never presented
 * as a verified measured zero.
 */
export type NeonQuotaSample = {
  dimension: string;
  limit: number;
  used: number | null;
  reserved: number;
  source: "dashboard" | "meter" | "estimate" | "unknown";
  confidence: number;
  metricKind: "cumulative" | "peak" | "current" | "estimated";
  resetsAt: string | null;
  notes: string;
  unknown?: boolean;
};

export const NEON_MIN_COMPUTE_CU = 0.25;
export const NEON_DEFAULT_STORAGE_ESTIMATE_GB = 0.25;

function finiteNonNegative(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function neonProjectUsageSamples(input: {
  project: Record<string, unknown>;
  computeLimit: number;
  storageLimit: number;
  fallbackResetsAt: string;
  storageEstimateGb?: number;
}): { samples: NeonQuotaSample[]; measured: boolean } | null {
  const { project, computeLimit, storageLimit } = input;
  const computeSeconds = finiteNonNegative(project.compute_time_seconds);
  const activeSeconds = finiteNonNegative(project.active_time_seconds);
  if (computeSeconds === null && activeSeconds === null) return null;

  const resetsAt = isoOrNull(project.consumption_period_end) ?? input.fallbackResetsAt;
  const periodStart = isoOrNull(project.consumption_period_start);
  const cuFloorSeconds = activeSeconds === null ? 0 : activeSeconds * NEON_MIN_COMPUTE_CU;
  const rawComputeSeconds = computeSeconds ?? 0;
  const computeSource: NeonQuotaSample["source"] =
    computeSeconds !== null ? "dashboard" : "estimate";
  const computeUsed =
    computeSource === "dashboard"
      ? Math.max(rawComputeSeconds, cuFloorSeconds) / 3600
      : cuFloorSeconds / 3600;
  const computeConfidence =
    computeSource === "dashboard" ? (activeSeconds !== null ? 0.8 : 0.65) : 0.4;

  const storageBytes = finiteNonNegative(project.synthetic_storage_size);
  const dataTransferBytes = finiteNonNegative(project.data_transfer_bytes);
  const writtenBytes = finiteNonNegative(project.written_data_bytes);
  const storageEstimate = Math.max(
    0.05,
    input.storageEstimateGb ?? NEON_DEFAULT_STORAGE_ESTIMATE_GB,
  );
  const storageMeasured = storageBytes !== null && storageBytes > 0;
  const storageUsed = storageMeasured
    ? Math.min(storageLimit, storageBytes / 1024 ** 3)
    : Math.min(storageLimit, storageEstimate);
  const sharedMetrics =
    `metric_origin=neon_project_detail;unbilled_provider_project_metrics;` +
    `compute_time_seconds=${computeSeconds ?? "missing"};` +
    `active_time_seconds=${activeSeconds ?? "missing"};` +
    `cu_hours_floor_min_cu=${NEON_MIN_COMPUTE_CU};` +
    `period_start=${periodStart ?? "unknown"};period_end=${resetsAt};` +
    `data_transfer_bytes=${dataTransferBytes ?? "missing"};` +
    `written_data_bytes=${writtenBytes ?? "missing"}`;

  const computeSample: NeonQuotaSample = {
    dimension: "compute_hours_month",
    limit: computeLimit,
    used: computeUsed,
    reserved: 0,
    source: computeSource,
    confidence: computeConfidence,
    metricKind: computeSource === "dashboard" ? "cumulative" : "estimated",
    resetsAt,
    notes:
      computeSource === "dashboard"
        ? `${sharedMetrics};cu_hours=max(compute_time_seconds,active_time_seconds*0.25)/3600;billing_invoice_not_available`
        : `${sharedMetrics};estimate_from_active_time_at_min_cu;compute_time_seconds_missing`,
  };

  const storageSample: NeonQuotaSample = storageMeasured
    ? {
        dimension: "database_storage_gb",
        limit: storageLimit,
        used: storageUsed,
        reserved: 0,
        source: "dashboard",
        confidence: 0.75,
        metricKind: "current",
        resetsAt: null,
        notes: `${sharedMetrics};synthetic_storage_size_bytes=${storageBytes};billing_invoice_not_available`,
      }
    : {
        dimension: "database_storage_gb",
        limit: storageLimit,
        used: storageUsed,
        reserved: 0,
        source: "estimate",
        confidence: 0.25,
        metricKind: "estimated",
        resetsAt: null,
        notes:
          `${sharedMetrics};synthetic_storage_size_bytes=${storageBytes ?? "missing"};` +
          `conservative_planning_estimate_gb=${storageEstimate};not_verified_zero;verify_provider_dashboard`,
      };

  return {
    samples: [computeSample, storageSample],
    measured: computeSource === "dashboard",
  };
}
