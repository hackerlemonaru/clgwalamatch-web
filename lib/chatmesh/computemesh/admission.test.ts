import { describe, expect, it } from "vitest";
import { evaluateComputeAdmission } from "./admission.mjs";

const now = 1_800_000_000_000;
const base = {
  connected: true,
  lastHeartbeatAt: now - 2_000,
  now,
  device: { model: "24066PC95I", androidSdk: 35 },
  telemetry: { batteryTempC: 31, availableMemMiB: 1800, freeStorageMiB: 30000 },
  lastVerifiedWorkload: { workload: "backup-checksum", completedAt: now - 30_000 },
};

describe("B99 ComputeMesh physical admission", () => {
  it("admits only with fresh authenticated device telemetry and workload verification", () => {
    const result = evaluateComputeAdmission(base);
    expect(result).toMatchObject({
      admitted: true,
      state: "healthy",
      reasons: [],
      verifiedWorkload: "backup-checksum",
    });
  });

  it("denies unauthenticated or missing device identity", () => {
    expect(evaluateComputeAdmission({ ...base, connected: false }).reasons).toContain(
      "transport_not_authenticated",
    );
    const noModel = evaluateComputeAdmission({
      ...base,
      device: { androidSdk: 35 },
    });
    expect(noModel.admitted).toBe(false);
    expect(noModel.reasons).toContain("device_model_missing");
    const oldSdk = evaluateComputeAdmission({
      ...base,
      device: { model: "x", androidSdk: 28 },
    });
    expect(oldSdk.reasons).toContain("android_sdk_invalid");
  });

  it("never treats missing or non-finite telemetry as valid", () => {
    for (const field of ["batteryTempC", "availableMemMiB", "freeStorageMiB"]) {
      const result = evaluateComputeAdmission({
        ...base,
        telemetry: { ...base.telemetry, [field]: null },
      });
      expect(result.admitted).toBe(false);
      expect(result.reasons).toContain(`telemetry_invalid:${field}`);
    }
    const nan = evaluateComputeAdmission({
      ...base,
      telemetry: { ...base.telemetry, batteryTempC: Number.NaN },
    });
    expect(nan.admitted).toBe(false);
  });

  it("expires stale heartbeat and stale or hint-only workload verification", () => {
    const staleHeartbeat = evaluateComputeAdmission({
      ...base,
      lastHeartbeatAt: now - 20_000,
    });
    expect(staleHeartbeat).toMatchObject({ admitted: false, state: "expired" });
    expect(staleHeartbeat.reasons).toContain("heartbeat_stale");

    const noWorkload = evaluateComputeAdmission({ ...base, lastVerifiedWorkload: null });
    expect(noWorkload.reasons).toContain("workload_verification_missing");

    const hintOnly = evaluateComputeAdmission({
      ...base,
      lastVerifiedWorkload: { workload: "realtime-hint", completedAt: now - 1_000 },
    });
    expect(hintOnly.admitted).toBe(false);
    expect(hintOnly.reasons).toContain("workload_verification_not_eligible");

    const staleVerification = evaluateComputeAdmission({
      ...base,
      lastVerifiedWorkload: {
        workload: "backup-checksum",
        completedAt: now - 11 * 60_000,
      },
    });
    expect(staleVerification).toMatchObject({ admitted: false, state: "expired" });
    expect(staleVerification.reasons).toContain("workload_verification_expired");
  });
});
