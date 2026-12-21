import { describe, expect, it } from "vitest";
import {
  desiredNodeState,
  parseNovaStatus,
  shouldApplyState,
  type NovaHealthInput,
} from "./nova";
import {
  capacityPlan,
  DEFAULT_CAPACITY_ASSUMPTIONS,
  DEFAULT_CAPACITY_LIMITS,
  estimateCapacityScenario,
} from "./capacity";
import {
  canAdvanceMigration,
  isSafeReplacementTarget,
  monthsUntilFull,
  planDatabasePlacement,
} from "./database-placement";

const healthy: NovaHealthInput = {
  availableMiB: 2700,
  totalMiB: 3363,
  swapUsedMiB: 0,
  memoryPsi: 0,
  ioPsi: 0.1,
  cpuPsi: 0,
  deferOptionalJobs: false,
  reduceNewWorkloads: false,
  latencyMs: 40,
  gatewayReachable: true,
  smartHealth: "PASSED",
};

describe("NOVA status and node state", () => {
  it("parses the live status shape and rejects malformed input", () => {
    const parsed = parseNovaStatus({
      timestamp: 1797791958,
      mode: "normal",
      metrics: {
        available_mib: 2762,
        total_mib: 3363,
        swap_used_mib: 0,
        memory_psi: 0,
        io_psi: 0.02,
        cpu_psi: 0,
      },
      defer_optional_jobs: false,
      reduce_new_workloads: false,
      actions: {},
      last_reclaim: 0,
      last_writeback: 0,
    });
    expect(parsed?.metrics.availableMiB).toBe(2762);
    expect(parseNovaStatus({ mode: "normal", metrics: {} })).toBeNull();
    expect(parseNovaStatus(null)).toBeNull();
  });

  it("maps NOVA flags and resource pressure to healthy/warning/draining", () => {
    expect(desiredNodeState(healthy)).toEqual({
      state: "healthy",
      reason: "within_thresholds",
    });
    expect(desiredNodeState({ ...healthy, deferOptionalJobs: true }).state).toBe(
      "warning",
    );
    expect(desiredNodeState({ ...healthy, availableMiB: 800 }).state).toBe("warning");
    expect(desiredNodeState({ ...healthy, reduceNewWorkloads: true }).state).toBe(
      "draining",
    );
    expect(desiredNodeState({ ...healthy, memoryPsi: 30 }).state).toBe("draining");
    expect(desiredNodeState({ ...healthy, gatewayReachable: false }).state).toBe(
      "draining",
    );
    expect(desiredNodeState({ ...healthy, smartHealth: "FAILED" }).state).toBe(
      "draining",
    );
    expect(desiredNodeState({ ...healthy, latencyMs: null }).state).toBe("warning");
  });

  it("requires stable samples before changing state and never overrides operator states", () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    const recent = [
      { state: "warning", capturedAt: new Date(now.getTime() - 10_000) },
      { state: "warning", capturedAt: new Date(now.getTime() - 45_000) },
    ];
    expect(
      shouldApplyState({ current: "healthy", desired: "warning", recent, now }),
    ).toMatchObject({ apply: true, to: "warning" });
    // Single spike does not flip routing.
    expect(
      shouldApplyState({
        current: "healthy",
        desired: "warning",
        recent: [{ state: "warning", capturedAt: new Date(now.getTime() - 5_000) }],
        now,
      }),
    ).toMatchObject({ apply: false, reason: "stability_samples_not_met" });
    // Draining needs three healthy samples before recovery.
    expect(
      shouldApplyState({
        current: "draining",
        desired: "healthy",
        recent: [
          { state: "healthy", capturedAt: new Date(now.getTime() - 10_000) },
          { state: "healthy", capturedAt: new Date(now.getTime() - 40_000) },
        ],
        now,
      }),
    ).toMatchObject({ apply: false });
    expect(
      shouldApplyState({
        current: "draining",
        desired: "warning",
        recent: [
          { state: "warning", capturedAt: new Date(now.getTime() - 10_000) },
          { state: "warning", capturedAt: new Date(now.getTime() - 40_000) },
          { state: "warning", capturedAt: new Date(now.getTime() - 70_000) },
        ],
        now,
      }),
    ).toMatchObject({ apply: false, reason: "draining_requires_full_recovery" });
    expect(
      shouldApplyState({
        current: "quarantined",
        desired: "healthy",
        recent: [
          { state: "healthy", capturedAt: new Date(now.getTime() - 10_000) },
          { state: "healthy", capturedAt: new Date(now.getTime() - 40_000) },
        ],
        now,
      }),
    ).toMatchObject({ apply: false, reason: "operator_owned_state" });
  });
});

describe("zero-cost capacity model", () => {
  it("computes finite scenarios and flags bottlenecks", () => {
    const plan = capacityPlan();
    expect(plan.map((row) => row.dau)).toEqual([100, 250, 500, 1000]);
    for (const row of plan) {
      expect(row.realtimeMessagesPerMonth).toBeGreaterThan(0);
      expect(row.dbStorageGbMonth).toBeGreaterThan(0);
      expect(row.computeExhaustionDay).not.toBeNull();
    }
    const small = estimateCapacityScenario(100);
    expect(small.bottlenecks).not.toContain("realtime_message_quota");
    const large = estimateCapacityScenario(1000);
    expect(large.bottlenecks.length).toBeGreaterThan(0);
  });

  it("models independent active windows and a proactive migration forecast", () => {
    // Two always-active 0.25 CU databases consume 2 x 180 = 360 CU-h/month,
    // not one shared 14h/day window (105 CU-h).
    const active = estimateCapacityScenario(100, DEFAULT_CAPACITY_ASSUMPTIONS, {
      ...DEFAULT_CAPACITY_LIMITS,
      databaseWindows: [
        { nodeId: "neon-a", role: "writer", activeCu: 0.25, activeHoursPerDay: 24 },
        { nodeId: "neon-b", role: "standby", activeCu: 0.25, activeHoursPerDay: 24 },
      ],
    });
    expect(active.neonComputeHoursPerMonth).toBe(360);
    expect(active.databaseCompute).toHaveLength(2);
    expect(active.databaseCompute[0]?.computeHoursPerMonth).toBe(180);
    expect(active.databaseCompute[1]?.computeHoursPerMonth).toBe(180);
    // Each database exhausts its 100 CU-h budget on day 16 (100/180 * 30).
    expect(active.computeExhaustionDay).toBe(16);
    expect(active.proactiveMigrationDay).toBeLessThan(active.computeExhaustionDay!);
    expect(active.proactiveMigrationDay).toBe(13);

    // Optimizing one window to 8h/day halves that database's consumption while
    // the other independent window remains unchanged.
    const optimized = estimateCapacityScenario(100, DEFAULT_CAPACITY_ASSUMPTIONS, {
      ...DEFAULT_CAPACITY_LIMITS,
      databaseWindows: [
        { nodeId: "neon-a", role: "writer", activeCu: 0.25, activeHoursPerDay: 8 },
        { nodeId: "neon-b", role: "standby", activeCu: 0.25, activeHoursPerDay: 24 },
      ],
    });
    expect(optimized.neonComputeHoursPerMonth).toBe(240);
    expect(optimized.databaseCompute[0]?.computeHoursPerMonth).toBe(60);
    expect(optimized.databaseCompute[1]?.computeHoursPerMonth).toBe(180);
    expect(optimized.proactiveMigrationDay).toBe(13);
  });
});

describe("database placement planner", () => {
  const target = {
    nodeId: "target",
    name: "neon-2",
    state: "healthy" as const,
    ownerApproved: true,
    roles: ["chat-store"],
    admission: "allow" as const,
    usableStorageGb: 0.4,
    projectedMonthlyGrowthGb: 0.1,
  };

  it("does nothing while the source has runway", () => {
    expect(
      planDatabasePlacement({
        source: {
          nodeId: "src",
          admission: "allow",
          usableStorageGb: 0.4,
          monthsUntilFull: 8,
        },
        targets: [target],
      }),
    ).toEqual({ action: "none", reason: "source_has_runway" });
  });

  it("prepares migration before exhaustion when a safe target exists", () => {
    const plan = planDatabasePlacement({
      source: {
        nodeId: "src",
        admission: "warn",
        usableStorageGb: 0.1,
        monthsUntilFull: 1,
      },
      targets: [target],
    });
    expect(plan.action).toBe("prepare_migration");
    if (plan.action === "prepare_migration") {
      expect(plan.targetNodeId).toBe("target");
      expect(plan.steps).toContain(
        "fence old writer read-only and record fencing timestamp",
      );
    }
  });

  it("applies backpressure instead of promoting an unsafe or missing target", () => {
    const plan = planDatabasePlacement({
      source: {
        nodeId: "src",
        admission: "drain",
        usableStorageGb: 0.02,
        monthsUntilFull: 0.1,
      },
      targets: [{ ...target, admission: "drain", nodeId: "bad" }],
    });
    expect(plan.action).toBe("backpressure");
    expect(isSafeReplacementTarget({ ...target, state: "draining" })).toBe(false);
    expect(isSafeReplacementTarget(target)).toBe(true);
  });

  it("advances the migration state machine only in order", () => {
    expect(canAdvanceMigration("steady", "planning")).toBe(true);
    expect(canAdvanceMigration("planning", "copying")).toBe(true);
    expect(canAdvanceMigration("copying", "cutover")).toBe(false);
    expect(canAdvanceMigration("verifying", "fencing")).toBe(true);
    expect(canAdvanceMigration("fencing", "cutover")).toBe(true);
    expect(monthsUntilFull(0.4, 0.1)).toBe(4);
    expect(monthsUntilFull(0.4, 0)).toBe(Number.POSITIVE_INFINITY);
  });
});
