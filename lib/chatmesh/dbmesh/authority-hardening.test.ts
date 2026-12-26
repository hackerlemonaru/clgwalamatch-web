import { describe, expect, it } from "vitest";
import { designateRecoveryTargets } from "@/lib/chatmesh/dbmesh/replication";

describe("B91 recovery target designation", () => {
  it("designates one explicit recovery target instead of requiring every active database", () => {
    const policies = designateRecoveryTargets({
      candidates: [
        { nodeId: "neon-a", kind: "neon", priority: 100, eligible: true },
        { nodeId: "laptop-b", kind: "laptop-pg", priority: 90, eligible: true },
        { nodeId: "neon-c", kind: "neon", priority: 95, eligible: true },
      ],
    });
    expect(policies.get("laptop-b")).toMatchObject({
      enabled: true,
      required: true,
      mode: "standby",
    });
    expect(policies.get("neon-a")).toMatchObject({ enabled: false, required: false });
    expect(policies.get("neon-c")).toMatchObject({ enabled: false, required: false });
  });

  it("honours explicit partition policy and does not require row replication for offsite/NOVA recovery", () => {
    const explicit = designateRecoveryTargets({
      candidates: [
        { nodeId: "a", kind: "laptop-pg", priority: 100, eligible: true },
        { nodeId: "b", kind: "laptop-pg", priority: 90, eligible: true },
      ],
      partitionPolicy: { primaryTargetNodeId: "b", recoveryMode: "standby" },
    });
    expect(explicit.get("b")?.enabled).toBe(true);
    expect(explicit.get("a")?.enabled).toBe(false);

    const offsite = designateRecoveryTargets({
      candidates: [{ nodeId: "a", kind: "laptop-pg", priority: 100, eligible: true }],
      partitionPolicy: {
        recoveryMode: "offsite-backup",
        recoveryTargetCount: 0,
      },
    });
    expect(offsite.get("a")?.enabled).toBe(false);
    expect(offsite.get("a")?.required).toBe(false);

    const nova = designateRecoveryTargets({
      candidates: [{ nodeId: "a", kind: "laptop-pg", priority: 100, eligible: true }],
      partitionPolicy: { recoveryMode: "nova-recovery" },
    });
    expect(nova.get("a")?.enabled).toBe(false);
  });
});
