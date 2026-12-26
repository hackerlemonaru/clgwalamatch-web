import { describe, expect, it } from "vitest";
import {
  PROVIDER_QUOTA_BOUNDARIES,
  dauCapacityForecast,
  estimateDauForecast,
} from "./capacity-forecast";
import {
  buildCapacityForecastReport,
  renderCapacityForecastMarkdown,
} from "./capacity-forecast-report";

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
      expect(row.activeHoursPerDay).toBeLessThanOrEqual(24);
      expect(row.standbyActiveHoursPerDay).toBeGreaterThanOrEqual(row.activeHoursPerDay);
      expect(row.standbyActiveHoursPerDay).toBeLessThanOrEqual(24);
      expect(row.perNode.standby.computeCuHoursMonth).toBeGreaterThan(0);
      expect(row.cluster.standbyComputeCuHoursMonth).toBeGreaterThan(0);
      expect(row.storageGrowthGbPerNodeMonth).toBeGreaterThanOrEqual(0);
      expect(row.allocationTriggers.length).toBeGreaterThan(0);
      expect(row.freeMitigations.length).toBeGreaterThan(0);
      expect(row.noAdditionalFreeCapacityConditions.length).toBeGreaterThan(0);
    }
  });

  it("uses the 1 GB Neon project storage limit and reports 26.2 days to full at 500 heavy", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    const heavy500 = estimateDauForecast({
      dau: 500,
      workload: "heavy",
      periodStart: start,
    });
    expect(heavy500.storageLimitGbPerNode).toBe(1);
    expect(heavy500.storageSafeBudgetGbPerNode).toBe(0.75);
    expect(heavy500.storageGrowthGbPerNodeMonth).toBeCloseTo(0.8583, 4);
    expect(heavy500.storageAt30DaysGbPerNode).toBeCloseTo(1.1083, 4);
    expect(heavy500.storageSafeBudgetExhaustionDay).toBeCloseTo(17.5, 1);
    expect(heavy500.storageHardCapExhaustionDay).toBeCloseTo(26.2, 1);
    expect(heavy500.storageDaysToFull).toBeCloseTo(26.2, 1);
    expect(heavy500.storageExhaustionDay).toBeCloseTo(26.2, 1);
    expect(heavy500.storageHardCapExhaustionDate).not.toBeNull();
    expect(heavy500.bottlenecks).toContain("neon_storage_full_within_month");
    expect(heavy500.bottlenecks).toContain("neon_storage_safe_budget_exhausted");
  });

  it("distinguishes safe-budget exhaustion from hard-cap exhaustion", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    const light10 = estimateDauForecast({
      dau: 10,
      workload: "light",
      periodStart: start,
    });
    expect(light10.perNodeComputeCuHoursMonth).toBeLessThan(25);
    expect(light10.exhaustionDate).toBeNull();
    expect(light10.safeExhaustionDate).toBeNull();
    expect(light10.hardCapExhausted).toBe(false);
    expect(light10.safeBudgetExhausted).toBe(false);
    expect(light10.remainingReservePerNodeCuHours).toBeGreaterThan(0);

    const heavy500 = estimateDauForecast({
      dau: 500,
      workload: "heavy",
      periodStart: start,
    });
    expect(heavy500.perNodeComputeCuHoursMonth).toBeGreaterThan(100);
    expect(heavy500.hardCapExhausted).toBe(true);
    expect(heavy500.safeBudgetExhausted).toBe(true);
    expect(heavy500.hardCapExhaustionDay).toBeCloseTo(25.0, 1);
    expect(heavy500.safeBudgetExhaustionDay).toBeCloseTo(18.8, 1);
    expect(heavy500.hardCapExhaustionDay!).toBeGreaterThan(
      heavy500.safeBudgetExhaustionDay!,
    );
    expect(heavy500.exhaustionDay).toBe(heavy500.hardCapExhaustionDay);
    expect(heavy500.safeExhaustionDay).toBe(heavy500.safeBudgetExhaustionDay);
    expect(heavy500.hardCapExhaustionDate).not.toBeNull();
    expect(heavy500.bottlenecks).toContain("neon_compute_hard_cap");
  });

  it("models session overlap and autosuspend tail instead of a fixed active-hours cap", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    const heavy50 = estimateDauForecast({
      dau: 50,
      workload: "heavy",
      periodStart: start,
    });
    // 300 wakes/day, 300s session + 300s tail, 16h activity window.
    expect(heavy50.activeHoursPerDay).toBeGreaterThan(14);
    expect(heavy50.activeHoursPerDay).toBeLessThan(16.2);
    // A 60s replication interval keeps the standby awake through the active
    // window plus one 5-minute tail.
    expect(heavy50.perNode.standby.activeHoursPerDay).toBeCloseTo(
      Math.min(24, heavy50.activeHoursPerDay + 300 / 3600),
      1,
    );
    // Longer replication intervals reduce standby duty cycle.
    const sparse = estimateDauForecast({
      dau: 50,
      workload: "heavy",
      periodStart: start,
      standbyReplicationIntervalSeconds: 600,
    });
    expect(sparse.perNode.standby.activeHoursPerDay).toBeLessThan(
      heavy50.perNode.standby.activeHoursPerDay,
    );
    expect(sparse.perNode.standby.computeCuHoursMonth).toBeLessThan(
      heavy50.perNode.standby.computeCuHoursMonth,
    );
  });

  it("separates per-node budgets from aggregate cluster budgets and account storage", () => {
    const start = new Date("2026-12-01T00:00:00.000Z");
    const heavy500 = estimateDauForecast({
      dau: 500,
      workload: "heavy",
      periodStart: start,
    });
    expect(heavy500.perNode.writer.budgetCuHoursMonth).toBe(100);
    expect(heavy500.perNode.standby.budgetCuHoursMonth).toBe(100);
    expect(heavy500.cluster.nodes).toBe(2);
    expect(heavy500.cluster.writerNodes).toBe(1);
    expect(heavy500.cluster.standbyNodes).toBe(1);
    expect(heavy500.cluster.computeBudgetCuHoursMonth).toBe(200);
    expect(heavy500.cluster.computeCuHoursMonth).toBeCloseTo(
      heavy500.perNode.writer.computeCuHoursMonth +
        heavy500.perNode.standby.computeCuHoursMonth,
      2,
    );
    expect(heavy500.cluster.storage.accountStorageLimitGb).toBe(20);
    expect(heavy500.cluster.storage.perProjectHardCapExhaustionDay).toBeCloseTo(26.2, 1);
    expect(heavy500.cluster.storage.accountHardCapExhaustionDay).toBeNull();

    // Two writer nodes split the traffic and use two writer budgets without a
    // standby. At 100 heavy, half the traffic per writer fits inside the same
    // 16h activity window at a lower duty, extending the cluster hard-cap day
    // compared with one full-load writer node.
    const single = estimateDauForecast({
      dau: 100,
      workload: "heavy",
      periodStart: start,
    });
    const split = estimateDauForecast({
      dau: 100,
      workload: "heavy",
      periodStart: start,
      clusterNodes: 2,
      writerNodes: 2,
    });
    expect(split.cluster.standbyNodes).toBe(0);
    expect(split.cluster.writerNode.computeCuHoursMonth).toBeLessThan(
      single.perNode.writer.computeCuHoursMonth,
    );
    expect(split.cluster.hardCapExhaustionDay!).toBeGreaterThan(
      single.perNode.writer.hardCapExhaustionDay!,
    );
  });

  it("encodes provider quota scopes without summing org limits per project", () => {
    expect(PROVIDER_QUOTA_BOUNDARIES.neon.project.storageGb).toBe(1);
    expect(PROVIDER_QUOTA_BOUNDARIES.neon.account.storageGb).toBe(20);
    expect(PROVIDER_QUOTA_BOUNDARIES.supabase.project.concurrentRealtimeConnections).toBe(
      200,
    );
    expect(PROVIDER_QUOTA_BOUNDARIES.supabase.organization.egressGbPerMonth).toBe(5);
    expect(PROVIDER_QUOTA_BOUNDARIES.supabase.organization.storageGb).toBe(1);
    expect(PROVIDER_QUOTA_BOUNDARIES.supabase.organization.activeProjects).toBe(2);
    expect(PROVIDER_QUOTA_BOUNDARIES.ably.app.monthlyActiveUsers).toBe(500);
    expect(
      PROVIDER_QUOTA_BOUNDARIES.livekit.freeUserPool.webrtcParticipantMinutesPerMonth,
    ).toBe(5_000);
    expect(PROVIDER_QUOTA_BOUNDARIES.r2.account.storageGb).toBe(10);
  });

  it("renders report tables directly from forecast output", () => {
    const report = buildCapacityForecastReport({
      periodStart: new Date("2026-12-01T00:00:00.000Z"),
      generatedAt: new Date("2026-12-23T00:00:00.000Z"),
    });
    expect(report.rows).toHaveLength(18);
    const markdown = renderCapacityForecastMarkdown(report);
    const heavy500Row = report.rows.find(
      (row) => row.dau === 500 && row.workload === "heavy",
    )!;
    expect(markdown).toContain(
      `| 500 | heavy | 900,000 | ${heavy500Row.perNode.writer.activeHoursPerDay.toFixed(2)} |`,
    );
    expect(markdown).toContain("26.2");
    expect(markdown).toContain("17.5");
    expect(markdown).toContain("1.1083");
    expect(markdown).toContain("0.8583");
    expect(markdown).not.toMatch(/\b8\.7\b/);
    expect(markdown).toContain("Generated highlights");
    expect(markdown).toContain("Quota scopes");
  });
});
