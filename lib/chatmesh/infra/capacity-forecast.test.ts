import { describe, expect, it } from "vitest";
import { dauCapacityForecast, estimateDauForecast } from "./capacity-forecast";

describe("DAU x workload capacity forecast", () => {
  it("covers 10, 25, 50, 100, 250 and 500 DAU for light, moderate and heavy workloads", () => {
    const plan = dauCapacityForecast({
      periodStart: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(plan).toHaveLength(18);
    expect(new Set(plan.map((row) => row.dau))).toEqual(
      new Set([10, 25, 50, 100, 250, 500]),
    );
    expect(new Set(plan.map((row) => row.workload))).toEqual(
      new Set(["light", "moderate", "heavy"]),
    );
    for (const row of plan) {
      expect(row.perNodeComputeCuHoursMonth).toBeGreaterThan(0);
      expect(row.activeHoursPerDay).toBeGreaterThan(0);
      expect(row.storageGrowthGbPerNodeMonth).toBeGreaterThanOrEqual(0);
      expect(row.allocationTriggers.length).toBeGreaterThan(0);
      expect(row.freeMitigations.length).toBeGreaterThan(0);
      expect(row.noAdditionalFreeCapacityConditions.length).toBeGreaterThan(0);
    }
  });

  it("flags heavy 500 DAU above the free compute budget and light 10 DAU inside it", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    const light10 = estimateDauForecast({
      dau: 10,
      workload: "light",
      periodStart: start,
    });
    expect(light10.perNodeComputeCuHoursMonth).toBeLessThan(25);
    expect(light10.exhaustionDate).toBeNull();
    expect(light10.remainingReservePerNodeCuHours).toBeGreaterThan(0);

    const heavy500 = estimateDauForecast({
      dau: 500,
      workload: "heavy",
      periodStart: start,
    });
    expect(heavy500.perNodeComputeCuHoursMonth).toBeGreaterThan(100);
    expect(heavy500.exhaustionDay).not.toBeNull();
    expect(heavy500.exhaustionDay!).toBeLessThan(30);
    expect(heavy500.exhaustionDate).not.toBeNull();
    expect(heavy500.bottlenecks).toContain("neon_compute_hard_cap");
    expect(heavy500.remainingHardCapPerNodeCuHours).toBeLessThan(0);
    expect(heavy500.remainingReservePerNodeCuHours).toBe(0);
  });

  it("models storage growth per node and a free-plan storage exhaustion warning", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    const heavy500 = estimateDauForecast({
      dau: 500,
      workload: "heavy",
      periodStart: start,
    });
    expect(heavy500.storageGrowthGbPerNodeMonth).toBeGreaterThan(0.5);
    expect(heavy500.storageRemainingGbPerNodeAt30Days).toBeLessThan(0);
    expect(heavy500.storageDaysToFull).not.toBeNull();
    expect(heavy500.bottlenecks).toContain("neon_storage_full_within_month");
  });
});
