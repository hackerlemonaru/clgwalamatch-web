import { describe, expect, it } from "vitest";
import {
  AuxiliaryController,
  selectAuthoritativeSnapshot,
  signControlOperation,
  signPayload,
  stableStringify,
  verifySnapshotSignature,
  type ControlSnapshot,
  type ControllerEndpoint,
} from "./aux-controller";

const SECRET = "unit-control-secret";

function snapshot(
  account: string,
  epoch: number,
  version: number,
  payload: Partial<ControlSnapshot["payload"]> = {},
): ControlSnapshot {
  const now = Date.now();
  const unsigned = {
    account,
    controller: `control-${account.toLowerCase()}`,
    authorityEpoch: epoch,
    version,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30_000).toISOString(),
    payload: {
      registry: {},
      providers: {},
      quotaReservations: {},
      placements: {},
      circuitBreakers: {},
      config: {},
      ...payload,
    },
    lease: null,
    updatedAt: new Date(now).toISOString(),
  };
  return { ...unsigned, signature: signPayload(SECRET, stableStringify(unsigned)) };
}

describe("control-plane consistency protocol", () => {
  it("selects highest signed epoch/version and flags same-epoch conflicts", () => {
    const a = snapshot("A", 4, 10);
    const b = snapshot("B", 4, 8);
    const c = snapshot("C", 3, 99);
    expect(verifySnapshotSignature(SECRET, a)).toBe(true);
    expect(verifySnapshotSignature("wrong-secret", a)).toBe(false);
    const selected = selectAuthoritativeSnapshot([a, b, c]);
    expect(selected.snapshot?.account).toBe("A");
    expect(selected.snapshot?.version).toBe(10);
    expect(selected.conflict).toBe(false);

    const conflicting = snapshot("B", 4, 10, { registry: { x: { state: "healthy" } } });
    const withConflict = selectAuthoritativeSnapshot([a, conflicting]);
    expect(withConflict.conflict).toBe(true);
    expect(withConflict.reason).toBe("same_epoch_conflict");
  });

  it("refuses ownership changes while degraded and bounds offline admissions by snapshot lease", async () => {
    let now = Date.now();
    const liveFetch = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target.startsWith("https://control-a.invalid")) {
        return new Response(
          JSON.stringify(
            snapshot("A", 2, 5, {
              quotaReservations: { p1: { limit: 2, reserved: 2 } },
              circuitBreakers: { p2: { state: "open" } },
              placements: { part: { writerNodeId: "n1", ownershipEpoch: 2 } },
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("controller_down");
    }) as typeof fetch;
    const endpoints: ControllerEndpoint[] = [
      { label: "A", url: "https://control-a.invalid" },
      { label: "B", url: "https://control-b.invalid" },
    ];
    const aux = new AuxiliaryController({
      endpoints,
      signingKey: SECRET,
      fetchImpl: liveFetch,
      now: () => now,
    });
    const authority = await aux.authoritative();
    expect(authority.degraded).toBe(true);
    expect(authority.unavailable).toEqual(["B"]);
    expect(authority.snapshot.authorityEpoch).toBe(2);
    expect(aux.admissionDecision("p2", 1)).toEqual({
      admitted: false,
      code: "CIRCUIT_OPEN",
      source: "live",
    });
    expect(aux.admissionDecision("p1", 1)).toEqual({
      admitted: false,
      code: "QUOTA_EXHAUSTED",
      source: "live",
    });
    expect(aux.admissionDecision("p3", 1)).toEqual({ admitted: true, source: "live" });

    // Ownership changes fail closed while any controller is unavailable.
    const refused = await aux.assignPlacement("part", "n2", 3);
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe("DEGRADED_CONTROL_PLANE_OWNERSHIP_REFUSED");

    // After the bounded snapshot lease expires, new admissions fail closed.
    now = Date.parse(authority.snapshot.expiresAt) + 1_000;
    expect(aux.admissionDecision("p3", 1)).toEqual({
      admitted: false,
      code: "STALE_CONTROL_SNAPSHOT",
      source: "cache",
    });
  });

  it("signs operations deterministically for verification and rejects tampering", () => {
    const op = signControlOperation(SECRET, {
      type: "placement.assign",
      authorityEpoch: 3,
      issuedAt: 1_700_000_000_000,
      opId: "op_unit_12345678",
      payload: { partitionKey: "p", writerNodeId: "n", ownershipEpoch: 3 },
    });
    const data = stableStringify({
      opId: op.opId,
      type: op.type,
      authorityEpoch: op.authorityEpoch,
      issuedAt: op.issuedAt,
      payload: op.payload,
    });
    expect(op.signature).toBe(signPayload(SECRET, data));
    expect(signPayload(SECRET, data + " ")).not.toBe(op.signature);
  });
});
