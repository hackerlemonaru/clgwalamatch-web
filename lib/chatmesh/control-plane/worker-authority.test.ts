import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { pathToFileURL } from "node:url";

type OpBody = {
  ok?: boolean;
  code?: string;
  duplicate?: boolean;
  version?: number;
  authority?: {
    epoch?: number;
    expiresAt?: number;
    fenceToken?: string;
    controllerId?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

type CoreModule = {
  DEFAULTS: Record<string, number>;
  createInitialState: (
    now: number,
    controllerId: string,
    leaseMs?: number,
  ) => Record<string, unknown>;
  normalizeState: (
    state: unknown,
    now: number,
    controllerId: string,
  ) => Record<string, unknown>;
  applyOperation: (
    state: Record<string, unknown>,
    controllerId: string,
    op: Record<string, unknown>,
    now: number,
    policy?: Record<string, number | boolean>,
  ) => { status: number; body: OpBody };
};

let core: CoreModule;

function op(
  type: string,
  authorityEpoch: number,
  payload: Record<string, unknown>,
  issuedAt: number,
  opId = `op-${Math.random().toString(36).slice(2)}-${Date.now()}`,
) {
  return {
    opId,
    type,
    authorityEpoch,
    issuedAt,
    payload,
    signature: "x".repeat(64),
  };
}

describe("Cloudflare control-plane Worker authority core (B85, tested state machine)", () => {
  beforeAll(async () => {
    const url = pathToFileURL(
      path.join(process.cwd(), "services/cloudflare-control-plane/authority-core.mjs"),
    ).href;
    core = (await import(url)) as CoreModule;
  });

  it("has one durable authority, monotonic placement, idempotent replay and stale-op rejection", () => {
    const now = 10_000_000;
    const state = core.createInitialState(now, "controller-a");
    const assign = op(
      "placement.assign",
      1,
      { partitionKey: "conv-1", writerNodeId: "node-a", ownershipEpoch: 1 },
      now,
      "op-replay-0001",
    );
    const accepted = core.applyOperation(state, "controller-a", assign, now);
    expect(accepted.status).toBe(200);
    expect(accepted.body.ok).toBe(true);
    const replay = core.applyOperation(state, "controller-a", assign, now);
    expect(replay.body).toMatchObject({ ok: true, duplicate: true });
    expect(
      core.applyOperation(
        state,
        "controller-b",
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-1b", writerNodeId: "node-b", ownershipEpoch: 1 },
          now,
        ),
        now,
      ).status,
    ).toBe(421);
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-1", writerNodeId: "node-b", ownershipEpoch: 1 },
          now,
        ),
        now,
      ).body.code,
    ).toBe("STALE_OWNERSHIP");
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-2", writerNodeId: "node-a", ownershipEpoch: 2 },
          now,
        ),
        now,
      ).body.code,
    ).toBe("EPOCH_AHEAD_OF_AUTHORITY");
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op(
          "placement.assign",
          0,
          { partitionKey: "conv-2", writerNodeId: "node-a", ownershipEpoch: 1 },
          now,
        ),
        now,
      ).body.code,
    ).toBe("STALE_EPOCH");
    expect(
      core.applyOperation(state, "controller-a", op("lease.release", 1, {}, now), now)
        .status,
    ).toBe(200);
  });

  it("renews only through durable operations, fences on expiry, allows only one failover winner and rejects stale renewals", () => {
    const now = 20_000_000;
    const policy = {
      leaseMs: 10_000,
      maxLeaseMs: 40_000,
      clockSkewMs: 1000,
      opMaxSkewMs: 120_000,
    };
    const state = core.createInitialState(now, "controller-a", policy.leaseMs);
    // Explicit renewal extends the durable lease; standby cannot renew.
    const renew = core.applyOperation(
      state,
      "controller-a",
      op("lease.renew", 1, { holderId: "controller-a" }, now + 2000),
      now + 2000,
      policy,
    );
    expect(renew.status).toBe(200);
    const renewedUntil = Number(renew.body.authority?.expiresAt);
    expect(renewedUntil).toBe(now + 2000 + 10_000);
    expect(
      core.applyOperation(
        state,
        "controller-b",
        op("lease.renew", 1, { holderId: "controller-b" }, now + 2000),
        now + 2000,
        policy,
      ).body.code,
    ).toBe("NOT_AUTHORITY");

    // Before durable expiry plus skew, failover is refused (stale copies never used).
    expect(
      core.applyOperation(
        state,
        "controller-b",
        op(
          "authority.failover",
          1,
          { toController: "controller-b", epoch: 2 },
          now + 8000,
        ),
        now + 8000,
        policy,
      ).body.code,
    ).toBe("OLD_AUTHORITY_LEASE_ACTIVE");

    const afterExpiry = renewedUntil + 1000 + 1;
    // Two competing promotion requests for the same partition/epoch: first wins.
    const raceB = core.applyOperation(
      state,
      "controller-b",
      op(
        "authority.failover",
        1,
        { toController: "controller-b", epoch: 2 },
        afterExpiry,
      ),
      afterExpiry,
      policy,
    );
    expect(raceB.status).toBe(200);
    const raceC = core.applyOperation(
      state,
      "controller-c",
      op(
        "authority.failover",
        1,
        { toController: "controller-c", epoch: 2 },
        afterExpiry,
      ),
      afterExpiry,
      policy,
    );
    expect(raceC.body.code).toBe("EPOCH_NOT_ADVANCED");

    // Old authority's durable renewal/mutation is rejected (no local renew path).
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op("lease.renew", 2, { holderId: "controller-a" }, afterExpiry + 100),
        afterExpiry + 100,
        policy,
      ).body.code,
    ).toBe("NOT_AUTHORITY");
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op(
          "placement.assign",
          2,
          { partitionKey: "conv-x", writerNodeId: "node-a", ownershipEpoch: 2 },
          afterExpiry + 100,
        ),
        afterExpiry + 100,
        policy,
      ).body.code,
    ).toBe("NOT_AUTHORITY");

    // Controller B as authority can place; old token after another failover rejected.
    expect(
      core.applyOperation(
        state,
        "controller-b",
        op(
          "placement.assign",
          2,
          { partitionKey: "conv-x", writerNodeId: "node-b", ownershipEpoch: 2 },
          afterExpiry + 100,
        ),
        afterExpiry + 100,
        policy,
      ).status,
    ).toBe(200);
    const tokenB = raceB.body.authority?.fenceToken;

    // Restarted/loaded after expiry with no renewal starts as standby.
    const reloaded = core.normalizeState(
      JSON.parse(JSON.stringify(state)),
      afterExpiry + 50_000,
      "controller-b",
    );
    const late = afterExpiry + 50_000;
    const lateRenewal = core.applyOperation(
      reloaded,
      "controller-b",
      op("lease.renew", 2, { holderId: "controller-b" }, late),
      late,
      policy,
    );
    expect(lateRenewal.body).toMatchObject({
      ok: false,
      code: "AUTHORITY_LEASE_EXPIRED",
    });
    expect(
      core.applyOperation(
        reloaded,
        "controller-c",
        op(
          "authority.failover",
          2,
          { toController: "controller-c", epoch: 3 },
          late + 60_001,
        ),
        late + 60_001,
        policy,
      ).status,
    ).toBe(200);
    // Stale fence token is rejected.
    expect(
      core.applyOperation(
        reloaded,
        "controller-c",
        op(
          "placement.assign",
          3,
          {
            partitionKey: "conv-token",
            writerNodeId: "node-c",
            ownershipEpoch: 3,
            fenceToken: tokenB,
          },
          late + 60_002,
        ),
        late + 60_002,
        policy,
      ).body.code,
    ).toBe("STALE_FENCE_TOKEN");
  });

  it("supports explicit fenced recovery, bounded clock skew and snapshot signing input", () => {
    const now = 30_000_000;
    const policy = {
      leaseMs: 10_000,
      maxLeaseMs: 40_000,
      clockSkewMs: 1000,
      opMaxSkewMs: 5000,
    };
    const state = core.createInitialState(now, "controller-a");
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op("breaker.set", 1, { providerId: "p1", state: "open" }, now + 60_000),
        now,
        policy,
      ).body.code,
    ).toBe("OP_EXPIRED");
    // Explicit forceFence recovery fences the old authority in the same store
    // transaction, so its next mutation is rejected even inside old lease.
    expect(
      core.applyOperation(
        state,
        "controller-b",
        op(
          "authority.failover",
          1,
          { toController: "controller-b", epoch: 2, forceFence: true },
          now + 500,
        ),
        now + 500,
        policy,
      ).status,
    ).toBe(200);
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-f", writerNodeId: "node-a", ownershipEpoch: 1 },
          now + 600,
        ),
        now + 600,
        policy,
      ).body.code,
    ).toBe("NOT_AUTHORITY");
    // Migration of an older non-empty DO state starts fenced (expired), not
    // automatically owned by whichever controller loads it.
    const migrated = core.normalizeState(
      { authorityEpoch: 3, version: 4, payload: {}, processed: {} },
      now,
      "controller-c",
    );
    expect((migrated.authority as { expiresAt: number }).expiresAt).toBe(0);
    expect(
      core.applyOperation(
        migrated,
        "controller-c",
        op(
          "placement.assign",
          3,
          { partitionKey: "conv-m", writerNodeId: "node-c", ownershipEpoch: 3 },
          now,
        ),
        now,
        policy,
      ).body.code,
    ).toBe("AUTHORITY_LEASE_EXPIRED");
  });

  it("B92: observer controller pauses automatic authority changes and allows only explicit fenced recovery", () => {
    const now = 40_000_000;
    const policy = {
      leaseMs: 10_000,
      maxLeaseMs: 40_000,
      clockSkewMs: 1000,
      opMaxSkewMs: 5000,
      operatorFencedOnly: true,
    };
    const state = core.createInitialState(now, "controller-a");
    // Even after the old lease expires, a normal failover is paused.
    const paused = core.applyOperation(
      state,
      "controller-b",
      op(
        "authority.failover",
        1,
        { toController: "controller-b", epoch: 2 },
        now + 30_000,
      ),
      now + 30_000,
      policy,
    );
    expect(paused.status).toBe(409);
    expect(paused.body.code).toBe("AUTHORITY_CHANGES_PAUSED_REQUIRES_FENCED_RECOVERY");
    // A non-authority controller still cannot mutate.
    expect(
      core.applyOperation(
        state,
        "controller-c",
        op(
          "placement.assign",
          1,
          { partitionKey: "conv-o", writerNodeId: "node-c", ownershipEpoch: 1 },
          now + 200,
        ),
        now + 200,
        policy,
      ).body.code,
    ).toBe("NOT_AUTHORITY");
    // Explicitly signed forceFence recovery is the only authority change.
    const recovered = core.applyOperation(
      state,
      "controller-b",
      op(
        "authority.failover",
        1,
        { toController: "controller-b", epoch: 2, forceFence: true },
        now + 30_001,
      ),
      now + 30_001,
      policy,
    );
    expect(recovered.status).toBe(200);
    expect(recovered.body.authority?.epoch).toBe(2);
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op(
          "placement.assign",
          2,
          { partitionKey: "conv-o", writerNodeId: "node-a", ownershipEpoch: 2 },
          now + 30_002,
        ),
        now + 30_002,
        policy,
      ).body.code,
    ).toBe("NOT_AUTHORITY");
  });

  it("B93: standby accepts signed snapshot catch-up without write authority and rejects stale or conflicting updates", () => {
    const now = 50_000_000;
    const policy = {
      leaseMs: 10_000,
      maxLeaseMs: 40_000,
      clockSkewMs: 1000,
      opMaxSkewMs: 5000,
    };
    const state = core.createInitialState(now, "controller-a");
    const controllerBState = core.createInitialState(now, "controller-b");
    // Authority moves to B at epoch 2 on B's independent durable store.
    expect(
      core.applyOperation(
        controllerBState,
        "controller-b",
        op(
          "authority.failover",
          1,
          { toController: "controller-b", epoch: 2, forceFence: true },
          now + 100,
        ),
        now + 100,
        policy,
      ).status,
    ).toBe(200);
    const payload = {
      registry: { r: 1 },
      providers: { p: 1 },
      quotaReservations: {},
      placements: { part: { writerNodeId: "node-a", ownershipEpoch: 2 } },
      circuitBreakers: {},
      config: {},
      replicatedVersion: 5,
    };
    // Standby A accepts the newer signed replica even though it has no lease.
    const applied = core.applyOperation(
      state,
      "controller-a",
      op("snapshot.update", 2, payload, now + 2000),
      now + 2000,
      policy,
    );
    expect(applied.status).toBe(200);
    expect(applied.body.version).toBe(5);
    expect((state.authority as { epoch: number }).epoch).toBe(2);
    expect((state.authority as { expiresAt: number }).expiresAt).toBe(0);
    expect((state.authority as { controllerId: string | null }).controllerId).toBeNull();
    expect(
      (state.payload as { placements: Record<string, { writerNodeId: string }> })
        .placements.part?.writerNodeId,
    ).toBe("node-a");
    // Replication never grants ownership writes.
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op(
          "placement.assign",
          2,
          { partitionKey: "part", writerNodeId: "node-a", ownershipEpoch: 3 },
          now + 2100,
        ),
        now + 2100,
        policy,
      ).body.code,
    ).toBe("NOT_AUTHORITY");
    // Older versions and equal-version divergent payloads are rejected.
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op("snapshot.update", 2, { ...payload, replicatedVersion: 4 }, now + 2200),
        now + 2200,
        policy,
      ).body.code,
    ).toBe("STALE_SNAPSHOT_VERSION");
    expect(
      core.applyOperation(
        state,
        "controller-a",
        op(
          "snapshot.update",
          2,
          { ...payload, replicatedVersion: 5, registry: { r: 2 } },
          now + 2300,
        ),
        now + 2300,
        policy,
      ).body.code,
    ).toBe("SNAPSHOT_CONFLICT");
    // A higher signed epoch fences an active lower-epoch local authority lease.
    const controllerB = core.createInitialState(now, "controller-b");
    expect(
      core.applyOperation(
        controllerB,
        "controller-c",
        op("snapshot.update", 2, payload, now + 3000),
        now + 3000,
        policy,
      ).status,
    ).toBe(200);
    expect((controllerB.authority as { expiresAt: number }).expiresAt).toBe(0);
    expect(
      core.applyOperation(
        controllerB,
        "controller-b",
        op(
          "placement.assign",
          2,
          { partitionKey: "part", writerNodeId: "node-b", ownershipEpoch: 2 },
          now + 3100,
        ),
        now + 3100,
        policy,
      ).body.code,
    ).toBe("NOT_AUTHORITY");
  });
});
