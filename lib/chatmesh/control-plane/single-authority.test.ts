import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  SingleAuthorityController,
  signOperation,
  type SignedOperation,
} from "./single-authority";

const KEY = "unit-single-authority-key";

function makeControllers(start = 1_000_000, leaseMs = 30_000) {
  let now = start;
  const clock = () => now;
  const advance = (ms: number) => {
    now += ms;
  };
  const options = (id: string) => ({
    controllerId: id,
    signingKey: KEY,
    initialAuthorityController: "A",
    initialEpoch: 1,
    leaseMs,
    clockSkewMs: 1_000,
    now: clock,
  });
  return {
    A: new SingleAuthorityController(options("A")),
    B: new SingleAuthorityController(options("B")),
    C: new SingleAuthorityController(options("C")),
    now: clock,
    advance,
  };
}

function op(
  type: SignedOperation["type"],
  authorityEpoch: number,
  payload: Record<string, unknown>,
  issuedAt = Date.now(),
  opId = randomUUID(),
): SignedOperation {
  return signOperation(KEY, { opId, type, authorityEpoch, issuedAt, payload });
}

describe("single-authority control plane", () => {
  it("grants conflicting ownership from only the authority in a 1-vs-2 controller partition", async () => {
    const { A, B, C, now } = makeControllers();
    const issuedAt = now();
    // All three controllers are "reachable" but only A is authoritative.
    // Direct concurrent conflicting ownership requests hit every endpoint.
    const requests: { target: "A" | "B" | "C"; op: SignedOperation }[] = [
      {
        target: "A",
        op: op(
          "placement.assign",
          1,
          { partitionKey: "conv-aa", writerNodeId: "node-a", ownershipEpoch: 1 },
          issuedAt,
        ),
      },
      {
        target: "B",
        op: op(
          "placement.assign",
          1,
          { partitionKey: "conv-aa", writerNodeId: "node-b", ownershipEpoch: 1 },
          issuedAt,
        ),
      },
      {
        target: "C",
        op: op(
          "placement.assign",
          1,
          { partitionKey: "conv-aa", writerNodeId: "node-c", ownershipEpoch: 1 },
          issuedAt,
        ),
      },
    ];
    const [ra, rb, rc] = await Promise.all([
      Promise.resolve(A.execute(requests[0]!.op)),
      Promise.resolve(B.execute(requests[1]!.op)),
      Promise.resolve(C.execute(requests[2]!.op)),
    ]);
    const accepted = [ra, rb, rc].filter((r) => r.ok);
    expect(accepted).toHaveLength(1);
    expect(ra.ok).toBe(true);
    expect(rb).toMatchObject({ ok: false, code: "NOT_AUTHORITY" });
    expect(rc).toMatchObject({ ok: false, code: "NOT_AUTHORITY" });
    // Only A holds the placement; B and C have no conflicting grant.
    expect(A.readSnapshot(now()).placements["conv-aa"]?.writerNodeId).toBe("node-a");
    expect(B.readSnapshot(now()).placements["conv-aa"]).toBeUndefined();
    expect(C.readSnapshot(now()).placements["conv-aa"]).toBeUndefined();
  });

  it("rejects stale compositions, stale versions, bad signatures and replays", () => {
    const { A, now } = makeControllers();
    const ts = now();
    const first = op(
      "placement.assign",
      1,
      { partitionKey: "conv-1", writerNodeId: "n1", ownershipEpoch: 1 },
      ts,
    );
    expect(A.execute(first).ok).toBe(true);
    const replay = A.execute(first);
    expect(replay).toMatchObject({ ok: true, duplicate: true });
    expect(A.readSnapshot(now()).version).toBe(1);

    const stale = op(
      "placement.assign",
      1,
      { partitionKey: "conv-1", writerNodeId: "n2", ownershipEpoch: 1 },
      ts,
    );
    expect(A.execute(stale)).toMatchObject({ ok: false, code: "STALE_OWNERSHIP" });

    const staleEpoch = op(
      "placement.assign",
      0,
      { partitionKey: "conv-2", writerNodeId: "n2", ownershipEpoch: 1 },
      ts,
    );
    expect(A.execute(staleEpoch)).toMatchObject({ ok: false, code: "STALE_EPOCH" });

    const ahead = op(
      "placement.assign",
      1,
      { partitionKey: "conv-2", writerNodeId: "n2", ownershipEpoch: 2 },
      ts,
    );
    expect(A.execute(ahead)).toMatchObject({
      ok: false,
      code: "EPOCH_AHEAD_OF_AUTHORITY",
    });

    const bad = {
      ...op(
        "placement.assign",
        1,
        { partitionKey: "conv-3", writerNodeId: "n3", ownershipEpoch: 1 },
        ts,
      ),
      signature: "0".repeat(64),
    };
    expect(A.execute(bad)).toMatchObject({ ok: false, code: "BAD_SIGNATURE" });

    expect(A.execute(op("snapshot.update", 1, { version: 1 }, ts))).toMatchObject({
      ok: false,
      code: "STALE_VERSION",
    });
    expect(A.execute(op("snapshot.update", 1, { version: 2 }, ts))).toMatchObject({
      ok: true,
    });

    // Reconciliation is monotonic and cannot roll back a placement epoch.
    expect(
      A.execute(
        op(
          "placement.reconcile",
          1,
          {
            placements: [
              { partitionKey: "conv-1", writerNodeId: "n0", ownershipEpoch: 0 },
            ],
          },
          ts,
        ),
      ),
    ).toMatchObject({ ok: true });
    const snapshot = A.readSnapshot(now());
    expect(snapshot.placements["conv-1"]?.writerNodeId).toBe("n1");
    expect(snapshot.placements["conv-1"]?.ownershipEpoch).toBe(1);
  });

  it("fences the old authority after lease expiry and fails over safely with a higher epoch", () => {
    const { A, B, C, now, advance } = makeControllers(5_000_000, 10_000);
    const t0 = now();
    const before = op(
      "placement.assign",
      1,
      { partitionKey: "conv-x", writerNodeId: "node-a", ownershipEpoch: 1 },
      t0,
    );
    expect(A.execute(before).ok).toBe(true);

    // Failover before expiry is refused, so both A and B never mutate at once.
    advance(5_000);
    expect(
      B.execute(op("authority.failover", 1, { toController: "B", epoch: 2 }, now())),
    ).toMatchObject({ ok: false, code: "OLD_AUTHORITY_LEASE_ACTIVE" });

    // After expiry A self-fences; B still refuses normal mutations until failover.
    advance(10_000);
    expect(
      A.execute(
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-x", writerNodeId: "node-a", ownershipEpoch: 2 },
          now(),
        ),
      ),
    ).toMatchObject({ ok: false, code: "AUTHORITY_LEASE_EXPIRED" });
    expect(
      B.execute(
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-x", writerNodeId: "node-b", ownershipEpoch: 2 },
          now(),
        ),
      ),
    ).toMatchObject({ ok: false, code: "NOT_AUTHORITY" });

    // A lower epoch failover is rejected.
    expect(
      B.execute(op("authority.failover", 1, { toController: "B", epoch: 1 }, now())),
    ).toMatchObject({ ok: false, code: "EPOCH_NOT_ADVANCED" });
    // A failover addressed to the wrong controller is rejected.
    expect(
      C.execute(op("authority.failover", 1, { toController: "B", epoch: 2 }, now())),
    ).toMatchObject({ ok: false, code: "FAILOVER_TARGET_MISMATCH" });

    const failover = B.execute(
      op("authority.failover", 1, { toController: "B", epoch: 2 }, now()),
    );
    expect(failover).toMatchObject({ ok: true });
    expect(B.readSnapshot(now()).role).toBe("authority");
    expect(B.readSnapshot(now()).authority.epoch).toBe(2);

    // Stale old-epoch operation on A is rejected because its lease is fenced.
    expect(
      A.execute(
        op(
          "placement.assign",
          2,
          { partitionKey: "conv-x", writerNodeId: "node-a", ownershipEpoch: 2 },
          now(),
        ),
      ),
    ).toMatchObject({ ok: false, code: "AUTHORITY_LEASE_EXPIRED" });
    // New authority B accepts ownership with the new epoch.
    const promoted = B.execute(
      op(
        "placement.assign",
        2,
        { partitionKey: "conv-x", writerNodeId: "node-b", ownershipEpoch: 2 },
        now(),
      ),
    );
    expect(promoted.ok).toBe(true);
    expect(
      B.execute(
        op(
          "placement.assign",
          2,
          { partitionKey: "conv-y", writerNodeId: "node-b", ownershipEpoch: 2 },
          now(),
        ),
      ),
    ).toMatchObject({ ok: true });
  });
});
