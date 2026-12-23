import { describe, expect, it } from "vitest";
import { neonProjectUsageSamples } from "./neon-usage";

const LIMITS = {
  computeLimit: 100,
  storageLimit: 1,
  fallbackResetsAt: "2027-01-01T00:00:00.000Z",
  storageEstimateGb: 0.25,
};

describe("Neon project usage reconciliation", () => {
  it("uses provider project metrics for compute and labels missing storage as an estimate", () => {
    const result = neonProjectUsageSamples({
      ...LIMITS,
      project: {
        compute_time_seconds: 2702,
        active_time_seconds: 10728,
        synthetic_storage_size: 0,
        data_transfer_bytes: 3_179_036,
        written_data_bytes: 0,
        consumption_period_start: "2026-12-19T19:12:52Z",
        consumption_period_end: "2027-01-01T00:00:00Z",
      },
    });
    expect(result).not.toBeNull();
    expect(result!.measured).toBe(true);
    const compute = result!.samples.find((s) => s.dimension === "compute_hours_month")!;
    expect(compute.source).toBe("dashboard");
    expect(compute.used).toBeCloseTo(2702 / 3600, 6);
    expect(compute.resetsAt).toBe("2027-01-01T00:00:00.000Z");
    expect(compute.notes).toContain("billing_invoice_not_available");
    const storage = result!.samples.find((s) => s.dimension === "database_storage_gb")!;
    expect(storage.source).toBe("estimate");
    expect(storage.used).toBe(0.25);
    expect(storage.notes).toContain("not_verified_zero");
  });

  it("uses active_time_seconds at minimum CU as a conservative compute floor", () => {
    const result = neonProjectUsageSamples({
      ...LIMITS,
      project: { compute_time_seconds: 100, active_time_seconds: 10_000 },
    });
    const compute = result!.samples.find((s) => s.dimension === "compute_hours_month")!;
    expect(compute.used).toBeCloseTo((10_000 * 0.25) / 3600, 6);
  });

  it("uses provider storage when a positive synthetic size is reported", () => {
    const result = neonProjectUsageSamples({
      ...LIMITS,
      project: {
        compute_time_seconds: 0,
        active_time_seconds: 0,
        synthetic_storage_size: 400 * 1024 * 1024,
      },
    });
    const storage = result!.samples.find((s) => s.dimension === "database_storage_gb")!;
    expect(storage.source).toBe("dashboard");
    expect(storage.used).toBeCloseTo(400 / 1024, 6);
  });

  it("returns null when the project detail has no compute metrics", () => {
    expect(
      neonProjectUsageSamples({ ...LIMITS, project: { name: "missing-metrics" } }),
    ).toBeNull();
  });
});
