import { describe, expect, it } from "vitest";
import {
  assessQuota,
  canAdmitNewWork,
  canTransition,
  combineAdmission,
  emergencyReserve,
  forecastDays,
  usableRemaining,
} from "@/lib/chatmesh/quota/engine";

const NOW = new Date("2026-12-20T12:00:00.000Z");

describe("quota engine", () => {
  it("keeps a 20% emergency reserve and never goes negative", () => {
    expect(emergencyReserve(100)).toBe(20);
    expect(usableRemaining({ limit: 100, used: 50, reserved: 10 })).toBe(20);
    expect(usableRemaining({ limit: 100, used: 95, reserved: 10 })).toBe(0);
    expect(emergencyReserve(1)).toBe(0);
  });

  it("forecasts exhaustion from measured daily burn", () => {
    expect(forecastDays({ usableRemaining: 20, dailyBurn: 5, limit: 100 })).toBe(4);
    // A quiet period uses the conservative floor (0.5% of limit/day) instead
    // of infinite days: 20 / (100 * 0.005) = 40 days.
    expect(forecastDays({ usableRemaining: 20, dailyBurn: 0, limit: 100 })).toBe(40);
  });

  it("applies the 60/75/85/stop thresholds with a fresh sample", () => {
    const base = {
      dimension: "compute_cu_hours",
      limit: 100,
      used: 0,
      reserved: 0,
      source: "dashboard" as const,
      measuredAt: new Date(NOW.getTime() - 60_000).toISOString(),
      resetsAt: null,
    };
    expect(assessQuota({ ...base, used: 30 }, NOW).level).toBe("allow");
    expect(assessQuota({ ...base, used: 60 }, NOW).level).toBe("warn");
    expect(assessQuota({ ...base, used: 75 }, NOW).level).toBe("decline");
    expect(assessQuota({ ...base, used: 85 }, NOW).level).toBe("drain");
    expect(assessQuota({ ...base, used: 96 }, NOW).level).toBe("stop");
  });

  it("treats stale telemetry as stop, never allow", () => {
    const assessment = assessQuota(
      {
        dimension: "r2_storage_gb",
        limit: 10,
        used: 5,
        reserved: 0,
        source: "dashboard",
        measuredAt: new Date(NOW.getTime() - 3 * 60 * 60 * 1000).toISOString(),
        resetsAt: null,
      },
      NOW,
    );
    expect(assessment.stale).toBe(true);
    expect(assessment.level).toBe("stop");
  });

  it("combines dimensions so the worst one wins", () => {
    const low = assessQuota(
      {
        dimension: "a",
        limit: 100,
        used: 10,
        reserved: 0,
        source: "meter",
        measuredAt: NOW.toISOString(),
        resetsAt: null,
      },
      NOW,
    );
    const high = assessQuota(
      {
        dimension: "b",
        limit: 100,
        used: 88,
        reserved: 0,
        source: "meter",
        measuredAt: NOW.toISOString(),
        resetsAt: null,
      },
      NOW,
    );
    expect(combineAdmission([low, high])).toBe("drain");
  });

  it("admits work only to approved healthy nodes with the required role", () => {
    expect(
      canAdmitNewWork("healthy", { ownerApproved: true, roles: ["gateway"] }, "gateway"),
    ).toBe(true);
    expect(
      canAdmitNewWork("new", { ownerApproved: true, roles: ["gateway"] }, "gateway"),
    ).toBe(false);
    expect(
      canAdmitNewWork("healthy", { ownerApproved: false, roles: ["gateway"] }, "gateway"),
    ).toBe(false);
    expect(
      canAdmitNewWork("healthy", { ownerApproved: true, roles: ["media"] }, "gateway"),
    ).toBe(false);
  });

  it("enforces the node state machine", () => {
    expect(canTransition("new", "verifying")).toBe(true);
    expect(canTransition("verifying", "healthy")).toBe(true);
    expect(canTransition("healthy", "draining")).toBe(true);
    expect(canTransition("draining", "healthy")).toBe(true);
    expect(canTransition("retired", "healthy")).toBe(false);
    expect(canTransition("new", "healthy")).toBe(false);
  });
});
