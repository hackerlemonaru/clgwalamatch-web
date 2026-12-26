import { describe, expect, it } from "vitest";
import {
  assertLagWithinBound,
  buildFailoverPlan,
  canonicalJson,
  partitionMaxLagMs,
  rollbackEligibility,
  signFailoverPlan,
  summarizeFailureDetection,
  verifyFailoverPlan,
} from "./failover-operator";

const secret = "test-failover-signing-secret-1234567890";

function plan(now = new Date("2026-12-23T04:00:00Z")) {
  return buildFailoverPlan({
    partitionKey: "match:test",
    fromNodeId: "node-a",
    toNodeId: "node-b",
    ownershipEpoch: 7,
    actor: "owner:aryan",
    reason: "writer_unreachable",
    maxLagMs: 300_000,
    sourceReachable: false,
    observedLagMs: null,
    planWindowMs: 600_000,
    rollbackDeadlineMs: 1_800_000,
    now,
  });
}

describe("manual fenced failover operator", () => {
  it("signs and verifies a canonical failover plan round-trip", () => {
    const signed = signFailoverPlan(plan(), secret);
    expect(signed.signature).toMatch(/^[a-f0-9]{64}$/);
    const verified = verifyFailoverPlan(signed, {
      secret,
      now: new Date("2026-12-23T04:05:00Z"),
      operation: "failover",
      deadlineKind: "expiry",
    });
    expect(verified).toEqual({ ok: true, errors: [] });
  });

  it("rejects tampering, wrong key, operation mismatch and expiry", () => {
    const signed = signFailoverPlan(plan(), secret);
    const tampered = { ...signed, payload: { ...signed.payload, toNodeId: "node-evil" } };
    expect(
      verifyFailoverPlan(tampered, { secret, now: new Date("2026-12-23T04:05:00Z") })
        .errors,
    ).toContain("invalid_signature");
    expect(
      verifyFailoverPlan(signed, {
        secret: "another-secret-1234567890",
        now: new Date("2026-12-23T04:05:00Z"),
      }).errors,
    ).toContain("invalid_signature");
    expect(
      verifyFailoverPlan(signed, {
        secret,
        now: new Date("2026-12-23T04:05:00Z"),
        operation: "rollback",
      }).errors,
    ).toContain("operation_mismatch:failover");
    expect(
      verifyFailoverPlan(signed, { secret, now: new Date("2026-12-23T04:11:00Z") })
        .errors,
    ).toContain("plan_expired");
  });

  it("enforces the recovery deadline for rollback", () => {
    const signed = signFailoverPlan(plan(), secret);
    const beforeDeadline = verifyFailoverPlan(signed, {
      secret,
      now: new Date("2026-12-23T04:25:00Z"),
      operation: "failover",
      deadlineKind: "recovery",
    });
    expect(beforeDeadline.ok).toBe(true);
    const afterDeadline = verifyFailoverPlan(signed, {
      secret,
      now: new Date("2026-12-23T04:31:00Z"),
      operation: "failover",
      deadlineKind: "recovery",
    });
    expect(afterDeadline.errors).toContain("recovery_deadline_passed");
    expect(afterDeadline.ok).toBe(false);
  });

  it("rejects lag above the plan bound but permits unreachable-source lag bound to the fenced RPO check", () => {
    expect(() =>
      assertLagWithinBound({ observedLagMs: 400_000, maxLagMs: 300_000 }),
    ).toThrow(/failover_lag_exceeds_max/);
    expect(() =>
      assertLagWithinBound({ observedLagMs: 100_000, maxLagMs: 300_000 }),
    ).not.toThrow();
    expect(() =>
      assertLagWithinBound({ observedLagMs: null, maxLagMs: 300_000 }),
    ).not.toThrow();
    expect(partitionMaxLagMs([{ oldestChangeAgeMs: 1200, checkpointAgeMs: 5000 }])).toBe(
      5000,
    );
    expect(partitionMaxLagMs([])).toBeNull();
  });

  it("detects writer failure and requires a reachable standby", () => {
    const failed = summarizeFailureDetection({
      partitionKey: "match:test",
      writerNodeId: "a",
      ownershipEpoch: 1,
      migrationState: "steady",
      nodes: [
        { id: "a", name: "A", reachable: false, role: "writer" },
        { id: "b", name: "B", reachable: true, role: "standby" },
      ],
      observedLagMs: null,
    });
    expect(failed.failureDetected).toBe(true);
    expect(failed.reason).toBe("writer_unreachable");
    expect(failed.recommendedAction).toBe("manual_fenced_failover");

    const noStandby = summarizeFailureDetection({
      partitionKey: "match:test",
      writerNodeId: "a",
      ownershipEpoch: 1,
      migrationState: "steady",
      nodes: [
        { id: "a", name: "A", reachable: false, role: "writer" },
        { id: "b", name: "B", reachable: false, role: "standby" },
      ],
      observedLagMs: null,
    });
    expect(noStandby.reason).toBe("no_reachable_standby");
    expect(noStandby.recommendedAction).toBe("none");
  });

  it("allows signed rollback only for a failed pre-cutover claim and requires a reverse plan after completion", () => {
    expect(
      rollbackEligibility({
        writerNodeId: "a",
        fromNodeId: "a",
        toNodeId: "b",
        migrationState: "rollback",
      }),
    ).toEqual({ allowed: true, reason: "failed_before_cutover" });
    expect(
      rollbackEligibility({
        writerNodeId: "b",
        fromNodeId: "a",
        toNodeId: "b",
        migrationState: "steady",
      }),
    ).toEqual({ allowed: false, reason: "completed_failover_requires_reverse_plan" });
    expect(
      rollbackEligibility({
        writerNodeId: "a",
        fromNodeId: "a",
        toNodeId: "b",
        migrationState: "steady",
      }).allowed,
    ).toBe(false);
    expect(
      rollbackEligibility({
        writerNodeId: "c",
        fromNodeId: "a",
        toNodeId: "b",
        migrationState: "steady",
      }).allowed,
    ).toBe(false);
  });

  it("produces deterministic canonical JSON independent of key order", () => {
    expect(canonicalJson({ b: 1, a: { y: 2, x: 1 } })).toBe('{"a":{"x":1,"y":2},"b":1}');
  });
});
