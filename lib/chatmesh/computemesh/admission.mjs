/**
 * B99 ComputeMesh admission gate.
 *
 * A phone is admitted only with an authenticated, fresh device heartbeat,
 * physical-device identity (model + Android SDK), finite telemetry and a
 * successful non-hint workload verification. Missing/invalid telemetry never
 * becomes zero or healthy. Stale heartbeats and stale verification expire
 * automatically.
 */
export const ADMISSION_DEFAULTS = {
  staleHeartbeatMs: 15_000,
  verificationMaxAgeMs: 10 * 60_000,
  minAndroidSdk: 29,
};

export const ADMISSION_WORKLOADS = [
  "backup-checksum",
  "backup-compress",
  "backup-encrypt",
  "backup-store",
  "image-process",
  "provider-health",
  "quota-math",
];

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function evaluateComputeAdmission(input, options = {}) {
  const limits = { ...ADMISSION_DEFAULTS, ...(options ?? {}) };
  const now = finiteNumber(input?.now) ?? Date.now();
  const reasons = [];
  if (!input || input.connected !== true) reasons.push("transport_not_authenticated");
  const heartbeatAt = finiteNumber(input?.lastHeartbeatAt);
  if (heartbeatAt === null) {
    reasons.push("heartbeat_missing");
  } else if (now - heartbeatAt > limits.staleHeartbeatMs) {
    reasons.push("heartbeat_stale");
  } else if (heartbeatAt > now + 5_000) {
    reasons.push("heartbeat_clock_invalid");
  }
  const device = input?.device ?? {};
  const model = typeof device.model === "string" ? device.model.trim() : "";
  if (!model) reasons.push("device_model_missing");
  const androidSdk = finiteNumber(device.androidSdk);
  if (androidSdk === null || androidSdk < limits.minAndroidSdk) {
    reasons.push("android_sdk_invalid");
  }
  const telemetry = input?.telemetry ?? {};
  for (const field of ["batteryTempC", "availableMemMiB", "freeStorageMiB"]) {
    if (finiteNumber(telemetry[field]) === null) reasons.push(`telemetry_invalid:${field}`);
  }
  const verified = input?.lastVerifiedWorkload ?? null;
  if (!verified || typeof verified !== "object") {
    reasons.push("workload_verification_missing");
  } else {
    if (!ADMISSION_WORKLOADS.includes(verified.workload)) {
      reasons.push("workload_verification_not_eligible");
    }
    const completedAt = finiteNumber(verified.completedAt);
    if (completedAt === null) {
      reasons.push("workload_verification_time_missing");
    } else if (now - completedAt > limits.verificationMaxAgeMs) {
      reasons.push("workload_verification_expired");
    } else if (completedAt > now + 5_000) {
      reasons.push("workload_verification_clock_invalid");
    }
  }
  const stale =
    reasons.includes("heartbeat_stale") ||
    reasons.includes("workload_verification_expired");
  let state = "quarantined";
  if (reasons.length === 0) state = "healthy";
  else if (stale) state = "expired";
  else if (reasons.includes("transport_not_authenticated") || reasons.includes("heartbeat_missing")) {
    state = "unavailable";
  }
  return {
    admitted: reasons.length === 0,
    state,
    reasons,
    checkedAt: new Date(now).toISOString(),
    verifiedWorkload: verified?.workload ?? null,
  };
}
