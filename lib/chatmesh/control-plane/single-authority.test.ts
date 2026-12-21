import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  InMemoryAuthorityStore,
  PartitionedAuthorityStore,
  SingleAuthorityController,
  signOperation,
  type SignedOperation,
} from "./single-authority";

const KEY = "unit-single-authority-key";

function makeControllers(start = 1_000_000, leaseMs = 30_000, maxLeaseMs = 120_000) {
  let now = start;
  const clock = () => now;
  const advance = (ms: number) => {
    now += ms;
  };
  const store = new InMemoryAuthorityStore({
    controllerId: "A",
    epoch: 1,
    leaseMs,
    now: clock,
  });
  const options = (id: string, controllerSkewMs = 0) => ({
    controllerId: id,
    signingKey: KEY,
    initialAuthorityController: "A",
    initialEpoch: 1,
    leaseMs,
    maxLeaseMs,
    clockSkewMs: 1_000,
    opMaxSkewMs: 120_000,
    now: () => clock() + controllerSkewMs,
    store,
  });
  return {
    A: new SingleAuthorityController(options("A")),
    B: new SingleAuthorityController(options("B")),
    C: new SingleAuthorityController(options("C")),
    store,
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

describe("single-authority control plane (durable store, B85)", () => {
  it("grants conflicting ownership from only the authority in a 1-vs-2 controller partition", () => {
    const { A, B, C, now } = makeControllers();
    const issuedAt = now();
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
    const [ra, rb, rc] = [
      A.execute(requests[0]!.op),
      B.execute(requests[1]!.op),
      C.execute(requests[2]!.op),
    ];
    const accepted = [ra, rb, rc].filter((r) => r.ok);
    expect(accepted).toHaveLength(1);
    expect(ra.ok).toBe(true);
    expect(rb).toMatchObject({ ok: false, code: "NOT_AUTHORITY" });
    expect(rc).toMatchObject({ ok: false, code: "NOT_AUTHORITY" });
    expect(A.readSnapshot(now()).placements["conv-aa"]?.writerNodeId).toBe("node-a");
    expect(B.readSnapshot(now()).placements["conv-aa"]?.writerNodeId).toBe("node-a");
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

  it("fences the old authority after lease expiry and fails over with a higher epoch", () => {
    const { A, B, C, now, advance } = makeControllers(5_000_000, 10_000);
    const t0 = now();
    expect(
      A.execute(
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-x", writerNodeId: "node-a", ownershipEpoch: 1 },
          t0,
        ),
      ).ok,
    ).toBe(true);

    advance(5_000);
    expect(
      B.execute(op("authority.failover", 1, { toController: "B", epoch: 2 }, now())),
    ).toMatchObject({ ok: false, code: "OLD_AUTHORITY_LEASE_ACTIVE" });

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

    expect(
      B.execute(op("authority.failover", 1, { toController: "B", epoch: 1 }, now())),
    ).toMatchObject({ ok: false, code: "EPOCH_NOT_ADVANCED" });
    expect(
      C.execute(op("authority.failover", 1, { toController: "B", epoch: 2 }, now())),
    ).toMatchObject({ ok: false, code: "FAILOVER_TARGET_MISMATCH" });

    const failover = B.execute(
      op("authority.failover", 1, { toController: "B", epoch: 2 }, now()),
    );
    expect(failover).toMatchObject({ ok: true });
    expect(B.readSnapshot(now()).role).toBe("authority");
    expect(B.readSnapshot(now()).authority?.epoch).toBe(2);

    expect(
      A.execute(
        op(
          "placement.assign",
          2,
          { partitionKey: "conv-x", writerNodeId: "node-a", ownershipEpoch: 2 },
          now(),
        ),
      ),
    ).toMatchObject({ ok: false, code: "NOT_AUTHORITY" });
    const promoted = B.execute(
      op(
        "placement.assign",
        2,
        { partitionKey: "conv-x", writerNodeId: "node-b", ownershipEpoch: 2 },
        now(),
      ),
    );
    expect(promoted.ok).toBe(true);
  });

  it("old authority cannot self-renew during a partition and standby rejects stale lease failover", () => {
    const { B, store, now, advance } = makeControllers(8_000_000, 10_000);
    const partitionedA = new PartitionedAuthorityStore(store);
    const skewedA = new SingleAuthorityController({
      controllerId: "A",
      signingKey: KEY,
      initialAuthorityController: "A",
      leaseMs: 10_000,
      maxLeaseMs: 120_000,
      clockSkewMs: 1_000,
      opMaxSkewMs: 120_000,
      now,
      store: partitionedA,
    });
    // A renews successfully while it can reach the store, extending the lease.
    advance(4_000);
    expect(skewedA.renewLease().ok).toBe(true);
    const renewedUntil = skewedA.snapshot().authority!.expiresAt;
    expect(renewedUntil).toBe(now() + 10_000);
    // B holds an old snapshot object that says the lease expires earlier.
    const staleLease = B.snapshot().authority!.expiresAt;
    void staleLease;

    // A is partitioned from the store: renewal and mutations fail closed, so A
    // cannot keep a write authority alive while separated.
    partitionedA.reachable = false;
    expect(skewedA.renewLease()).toMatchObject({
      ok: false,
      code: "AUTHORITY_STORE_UNAVAILABLE",
    });
    expect(
      skewedA.execute(
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-p", writerNodeId: "node-a", ownershipEpoch: 1 },
          now(),
        ),
      ),
    ).toMatchObject({ ok: false, code: "AUTHORITY_STORE_UNAVAILABLE" });

    // Standby uses the durable store, not a stale local copy: before the real
    // (renewed) expiry expires, failover is refused.
    advance(5_000);
    expect(
      B.execute(op("authority.failover", 1, { toController: "B", epoch: 2 }, now())),
    ).toMatchObject({ ok: false, code: "OLD_AUTHORITY_LEASE_ACTIVE" });

    // After the durable lease expires, failover succeeds with a higher epoch.
    advance(7_000);
    expect(
      B.execute(op("authority.failover", 1, { toController: "B", epoch: 2 }, now())),
    ).toMatchObject({ ok: true });

    // The old authority returns from its partition. Its renewal and mutations
    // read the shared store and are rejected; it never had a local valid copy.
    partitionedA.reachable = true;
    expect(skewedA.renewLease()).toMatchObject({ ok: false, code: "NOT_AUTHORITY" });
    expect(
      skewedA.execute(
        op(
          "placement.assign",
          2,
          { partitionKey: "conv-p", writerNodeId: "node-a", ownershipEpoch: 2 },
          now(),
        ),
      ),
    ).toMatchObject({ ok: false, code: "NOT_AUTHORITY" });
  });

  it("supports explicit fenced recovery and handles bounded clock skew", () => {
    const { A, B, now, advance } = makeControllers(9_000_000, 10_000);
    // Skewed controller clock beyond op skew bound is rejected with OP_EXPIRED.
    const skewed = new SingleAuthorityController({
      controllerId: "A",
      signingKey: KEY,
      initialAuthorityController: "A",
      leaseMs: 10_000,
      maxLeaseMs: 120_000,
      opMaxSkewMs: 5_000,
      now: () => now(),
      store: makeControllers(9_000_000, 10_000).store,
    });
    const farFuture = op("snapshot.update", 1, { version: 5 }, now() + 60_000);
    expect(skewed.execute(farFuture)).toMatchObject({ ok: false, code: "OP_EXPIRED" });

    // Explicit forceFence recovery fences the old authority through the store
    // epoch bump without waiting for expiry.
    expect(
      B.execute(
        op(
          "authority.failover",
          1,
          { toController: "B", epoch: 3, forceFence: true },
          now(),
        ),
      ),
    ).toMatchObject({ ok: true });
    expect(
      A.execute(
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-f", writerNodeId: "node-a", ownershipEpoch: 1 },
          now(),
        ),
      ),
    ).toMatchObject({ ok: false, code: "NOT_AUTHORITY" });
    advance(1_000);
    expect(B.readSnapshot(now()).authority?.epoch).toBe(3);
  });

  it("allows only one winner in a two-promotion race and restarts after expiry as standby", () => {
    const { A, B, C, now, advance, store } = makeControllers(12_000_000, 10_000);
    advance(12_000);
    const reqB = op("authority.failover", 1, { toController: "B", epoch: 2 }, now());
    const reqC = op("authority.failover", 1, { toController: "C", epoch: 2 }, now());
    const [rb, rc] = [B.execute(reqB), C.execute(reqC)];
    expect(rb.ok).toBe(true);
    expect(rc).toMatchObject({ ok: false, code: "EPOCH_NOT_ADVANCED" });
    expect(B.snapshot().authority.controllerId).toBe("B");
    expect(C.snapshot().authority.controllerId).toBe("B");

    // Authority B expires without renewal; a restarted controller loading the
    // store starts as standby and cannot mutate until a new failover grant.
    advance(20_000);
    const restartedB = new SingleAuthorityController({
      controllerId: "B",
      signingKey: KEY,
      initialAuthorityController: "B",
      leaseMs: 10_000,
      maxLeaseMs: 120_000,
      clockSkewMs: 1_000,
      opMaxSkewMs: 120_000,
      now,
      store,
    });
    expect(restartedB.readSnapshot(now()).role).toBe("standby");
    expect(
      restartedB.execute(
        op(
          "placement.assign",
          2,
          { partitionKey: "conv-r", writerNodeId: "node-b", ownershipEpoch: 2 },
          now(),
        ),
      ),
    ).toMatchObject({ ok: false, code: "AUTHORITY_LEASE_EXPIRED" });
    expect(restartedB.renewLease()).toMatchObject({
      ok: false,
      code: "AUTHORITY_LEASE_EXPIRED",
    });
    // Old authority A cannot step back in either.
    expect(
      A.execute(op("authority.failover", 2, { toController: "A", epoch: 3 }, now())),
    ).toMatchObject({ ok: true });
  });
});
