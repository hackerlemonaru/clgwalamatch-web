import { describe, expect, it } from "vitest";
import {
  AuxiliaryController,
  selectAuthoritativeSnapshot,
  signControlOperation,
  signPayload,
  stableStringify,
  verifyRoutingManifest,
  verifySnapshotSignature,
  type ControlSnapshot,
  type ControllerEndpoint,
  type RoutingManifest,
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

  it("rejects stale compositions, expired snapshots for ownership, and isolated-controller authority", async () => {
    const now = Date.now();
    const snapAt = (
      account: string,
      epoch: number,
      version: number,
      expiresOffsetMs = 30_000,
    ) => {
      const base = snapshot(account, epoch, version);
      const unsigned = {
        ...base,
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + expiresOffsetMs).toISOString(),
      };
      delete (unsigned as { signature?: string }).signature;
      return { ...unsigned, signature: signPayload(SECRET, stableStringify(unsigned)) };
    };
    // A stale B (older epoch and version) never overrides A or C.
    const snapshots = [snapAt("A", 5, 12), snapAt("B", 4, 99), snapAt("C", 5, 11)];
    const selected = selectAuthoritativeSnapshot(snapshots, now);
    expect(selected.snapshot?.account).toBe("A");
    expect(selected.snapshot?.authorityEpoch).toBe(5);
    expect(selected.conflict).toBe(false);

    // Isolated B (only B reachable, stale epoch) cannot grant ownership:
    // authority falls back degraded and ownership changes are refused.
    const endpoints: ControllerEndpoint[] = [
      { label: "A", url: "https://c-a.invalid" },
      { label: "B", url: "https://c-b.invalid" },
      { label: "C", url: "https://c-c.invalid" },
    ];
    const isolatedFetch = (async (url: string | URL | Request) => {
      if (String(url).startsWith("https://c-b.invalid")) {
        return new Response(JSON.stringify(snapAt("B", 4, 99)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("controller_down");
    }) as typeof fetch;
    const isolated = new AuxiliaryController({
      endpoints,
      signingKey: SECRET,
      fetchImpl: isolatedFetch,
      now: () => now,
    });
    const isolatedAuthority = await isolated.authoritative();
    expect(isolatedAuthority.degraded).toBe(true);
    expect(isolatedAuthority.snapshot.account).toBe("B");
    expect(isolatedAuthority.snapshot.authorityEpoch).toBe(4);
    expect(await isolated.assignPlacement("part-x", "node-x", 5)).toMatchObject({
      ok: false,
      code: "DEGRADED_CONTROL_PLANE_OWNERSHIP_REFUSED",
    });

    // Even with all three controllers "reachable", an expired snapshot cannot
    // authorize a fresh ownership change; reads remain bounded-fail-closed.
    const expiredSnap = snapAt("A", 5, 12, -1_000);
    const expiredFetch = (async (url: string | URL | Request) => {
      const label = String(url).includes("c-b")
        ? "B"
        : String(url).includes("c-c")
          ? "C"
          : "A";
      return new Response(JSON.stringify(snapAt(label, 5, 12, -1_000)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const expiredAux = new AuxiliaryController({
      endpoints,
      signingKey: SECRET,
      fetchImpl: expiredFetch,
      now: () => now + 10_000,
    });
    const authorityExpired = await expiredAux.authoritative();
    expect(Date.parse(authorityExpired.snapshot.expiresAt)).toBeLessThan(now + 10_000);
    expect(await expiredAux.assignPlacement("part-y", "node-y", 6)).toMatchObject({
      ok: false,
      code: "EXPIRED_CONTROL_SNAPSHOT_OWNERSHIP_REFUSED",
    });
    expect(expiredSnap.signature).toHaveLength(64);

    // Two controllers attempt different ownership changes at the same epoch:
    // the controller accepts one and rejects the other as stale ownership.
    const state = {
      epoch: 7,
      version: 3,
      placements: {} as Record<string, { writerNodeId: string; ownershipEpoch: number }>,
      processed: new Set<string>(),
    };
    const racingFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/v1/snapshot")) {
        return new Response(
          JSON.stringify(
            snapshot("A", state.epoch, state.version, { placements: state.placements }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/v1/op")) {
        const op = JSON.parse(String(init?.body)) as {
          authorityEpoch: number;
          payload: Record<string, unknown>;
        };
        const partitionKey = String(op.payload.partitionKey);
        const ownershipEpoch = Number(op.payload.ownershipEpoch);
        if (op.authorityEpoch < state.epoch) {
          return new Response(JSON.stringify({ ok: false, code: "STALE_EPOCH" }), {
            status: 409,
          });
        }
        const existing = state.placements[partitionKey];
        if (existing && ownershipEpoch <= existing.ownershipEpoch) {
          return new Response(JSON.stringify({ ok: false, code: "STALE_OWNERSHIP" }), {
            status: 409,
          });
        }
        if (ownershipEpoch > state.epoch) {
          return new Response(
            JSON.stringify({ ok: false, code: "EPOCH_AHEAD_OF_AUTHORITY" }),
            { status: 409 },
          );
        }
        state.placements[partitionKey] = {
          writerNodeId: String(op.payload.writerNodeId),
          ownershipEpoch,
        };
        state.version += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            result: { placement: state.placements[partitionKey] },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      throw new Error("unexpected");
    }) as typeof fetch;
    const raceEndpoints: ControllerEndpoint[] = [
      { label: "A", url: "https://race-a.invalid" },
      { label: "B", url: "https://race-b.invalid" },
      { label: "C", url: "https://race-c.invalid" },
    ];
    const controller1 = new AuxiliaryController({
      endpoints: raceEndpoints,
      signingKey: SECRET,
      holderId: "controller-1",
      fetchImpl: racingFetch,
      now: () => now,
    });
    const controller2 = new AuxiliaryController({
      endpoints: raceEndpoints,
      signingKey: SECRET,
      holderId: "controller-2",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) =>
        racingFetch(
          String(url).replace("race-b", "race-a").replace("race-c", "race-a"),
          init,
        )) as typeof fetch,
      now: () => now,
    });
    const [r1, r2] = await Promise.all([
      controller1.assignPlacement("race-part", "node-b", 7),
      controller2.assignPlacement("race-part", "node-c", 7),
    ]);
    const oks = [r1, r2].filter((r) => r.ok);
    const rejects = [r1, r2].filter((r) => !r.ok);
    expect(oks).toHaveLength(1);
    expect(rejects).toHaveLength(1);
    expect(String(rejects[0]!.code)).toMatch(/STALE_OWNERSHIP|STALE_EPOCH/);
    expect(
      Object.keys(state.placements).filter((key) => key === "race-part"),
    ).toHaveLength(1);
  });

  it("prefers the authority holder when converged snapshots tie on epoch/version/payload", () => {
    const now = Date.now();
    const holder: ControlSnapshot = {
      ...snapshot("B", 6, 38),
      authority: {
        controllerId: "control-b",
        epoch: 6,
        expiresAt: now + 30_000,
      },
    };
    const standby: ControlSnapshot = {
      ...snapshot("A", 6, 38),
      authority: { controllerId: null, epoch: 6, expiresAt: 0 },
    };
    const selection = selectAuthoritativeSnapshot([standby, holder], now);
    expect(selection.conflict).toBe(false);
    expect(selection.snapshot?.account).toBe("B");
    // After the lease expires the durable authority holder is still preferred.
    const expired = selectAuthoritativeSnapshot(
      [standby, { ...holder, authority: { ...holder.authority!, expiresAt: now - 1 } }],
      now,
    );
    expect(expired.snapshot?.account).toBe("B");
  });

  it("fails closed admissions and ownership when live controllers disagree at the same epoch", async () => {
    const a = snapshot("A", 5, 12);
    const b = snapshot("B", 5, 12, { registry: { conflicting: { state: "healthy" } } });
    const endpoints: ControllerEndpoint[] = [
      { label: "A", url: "https://conflict-a.invalid" },
      { label: "B", url: "https://conflict-b.invalid" },
    ];
    const conflictFetch = (async (url: string | URL | Request) => {
      const body = String(url).includes("conflict-a") ? a : b;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const aux = new AuxiliaryController({
      endpoints,
      signingKey: SECRET,
      fetchImpl: conflictFetch,
      now: () => Date.now(),
    });
    const authority = await aux.authoritative();
    expect(authority.conflict).toBe(true);
    expect(authority.reason).toBe("same_epoch_conflict");
    expect(aux.admissionDecision("p1", 1)).toEqual({
      admitted: false,
      code: "CONTROL_SNAPSHOT_CONFLICT",
      source: "live",
    });
    const placement = await aux.assignPlacement("part", "n2", 3);
    expect(placement.ok).toBe(false);
    expect(placement.code).toBe("CONTROL_SNAPSHOT_CONFLICT_OWNERSHIP_REFUSED");
    expect(await aux.reconcile()).toMatchObject({
      refused: "same_epoch_conflict",
      updated: [],
    });
  });

  it("bounds admissions and refuses ownership when controllers are unavailable, then reconciles a returning observer", async () => {
    let now = Date.now();
    let bUp = false;
    let cUp = false;
    let bVersion = 5;
    const ops: { url: string; type: string }[] = [];
    const failingFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/v1/op")) {
        const op = JSON.parse(String(init?.body)) as { type: string };
        ops.push({ url: target, type: op.type });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.includes("c-a")) {
        return new Response(JSON.stringify(snapshot("A", 5, 10)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.includes("c-b")) {
        if (!bUp) throw new Error("controller_b_unavailable");
        return new Response(JSON.stringify(snapshot("B", 5, bVersion)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.includes("c-c")) {
        if (!cUp) throw new Error("controller_c_unavailable");
        return new Response(JSON.stringify(snapshot("C", 5, 10)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("unexpected_url");
    }) as typeof fetch;
    const endpoints: ControllerEndpoint[] = [
      { label: "A", url: "https://c-a.invalid" },
      { label: "B", url: "https://c-b.invalid" },
      { label: "C", url: "https://c-c.invalid" },
    ];
    const aux = new AuxiliaryController({
      endpoints,
      signingKey: SECRET,
      fetchImpl: failingFetch,
      now: () => now,
    });
    const degraded = await aux.authoritative();
    expect(degraded.degraded).toBe(true);
    expect(degraded.unavailable).toEqual(["B", "C"]);
    // A valid signed snapshot still permits bounded read admissions.
    expect(aux.admissionDecision("p1", 1)).toEqual({ admitted: true, source: "live" });
    // Ownership changes fail closed while any controller is unavailable.
    expect(await aux.assignPlacement("part", "n2", 3)).toMatchObject({
      ok: false,
      code: "DEGRADED_CONTROL_PLANE_OWNERSHIP_REFUSED",
    });
    // After the bounded snapshot lease expires, admissions also fail closed.
    now = Date.parse(degraded.snapshot.expiresAt) + 1_000;
    expect(aux.admissionDecision("p1", 1)).toMatchObject({
      admitted: false,
      code: "STALE_CONTROL_SNAPSHOT",
    });

    // Observers return with an older version; reconciliation catches the
    // lagging controller up while the current one is already caught up.
    now = Date.now();
    bUp = true;
    cUp = true;
    ops.length = 0;
    const reconciled = await aux.reconcile();
    expect(reconciled).toMatchObject({
      authorityEpoch: 5,
      source: "A",
      updated: ["B"],
      alreadyCurrent: expect.arrayContaining(["A", "C"]),
      unavailable: [],
      failed: [],
    });
    expect(ops).toContainEqual({
      url: "https://c-b.invalid/v1/op",
      type: "snapshot.update",
    });
    bVersion = 10;
    const recovered = await aux.authoritative();
    expect(recovered.degraded).toBe(false);
    expect(recovered.conflict).toBe(false);
    expect(aux.admissionDecision("p1", 1)).toEqual({ admitted: true, source: "live" });
    const assignment = await aux.assignPlacement("part", "n2", 3);
    expect(assignment.ok).toBe(true);
    expect(ops).toContainEqual({
      url: "https://c-a.invalid/v1/op",
      type: "placement.assign",
    });
  });

  it("verifies signed routing manifests, rejects stale versions and discovers a secondary when the primary is unreachable", async () => {
    const controllers: ControllerEndpoint[] = [
      { label: "A", url: "https://r-a.invalid" },
      { label: "B", url: "https://r-b.invalid" },
      { label: "C", url: "https://r-c.invalid" },
    ];
    const buildManifest = (version: number, issuedOffsetMs = 0): RoutingManifest => {
      const issued = new Date(Date.now() + issuedOffsetMs).toISOString();
      const unsigned = {
        schemaVersion: 1,
        manifestVersion: version,
        issuer: "test",
        issuedAt: issued,
        controllers,
        policy: {
          maxAttemptsPerEndpoint: 1,
          maxTotalAttempts: 4,
          requestTimeoutMs: 4000,
          failureThreshold: 3,
          cooldownMs: 15000,
          staleRejectMs: 30000,
        },
      };
      return { ...unsigned, signature: signPayload(SECRET, stableStringify(unsigned)) };
    };
    const fresh = buildManifest(3);
    expect(verifyRoutingManifest(SECRET, fresh)).toBe(true);
    expect(verifyRoutingManifest("wrong-secret", fresh)).toBe(false);
    expect(verifyRoutingManifest(SECRET, { ...fresh, manifestVersion: 99 })).toBe(false);

    // Primary (A) is completely unreachable; B serves the manifest.
    let manifestFromB: RoutingManifest = fresh;
    const calls: string[] = [];
    const failingPrimary = (async (url: string | URL | Request) => {
      const target = String(url);
      calls.push(target);
      if (target.startsWith("https://r-a.invalid"))
        throw new Error("primary_unreachable");
      if (target.startsWith("https://r-b.invalid/v1/routing")) {
        return new Response(JSON.stringify(manifestFromB), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("endpoint_unreachable");
    }) as typeof fetch;
    const aux = new AuxiliaryController({
      endpoints: controllers,
      signingKey: SECRET,
      fetchImpl: failingPrimary,
      now: () => Date.now(),
      sleep: async () => undefined,
    });
    const discovered = await aux.refreshEndpoints("A");
    expect(discovered.ok).toBe(true);
    expect(discovered.source).toBe("B");
    expect(discovered.manifestVersion).toBe(3);
    expect(discovered.unavailable).toEqual(["A"]);
    expect(discovered.controllers.map((item) => item.label)).toEqual(["A", "B", "C"]);

    // Older manifest versions and stale issuedAt are rejected.
    manifestFromB = buildManifest(2);
    const staleVersion = await aux.refreshEndpoints("B");
    expect(staleVersion.ok).toBe(false);
    expect(staleVersion.reason).toBe("routing_manifest_unavailable");
    manifestFromB = buildManifest(4, -120_000);
    const staleIssue = await aux.refreshEndpoints("B");
    expect(staleIssue.ok).toBe(false);
    expect(calls.some((item) => item.includes("r-a.invalid"))).toBe(true);
  });

  it("fails a signed operation over to the secondary without changing opId and without retrying 409 rejections", async () => {
    const endpoints: ControllerEndpoint[] = [
      { label: "A", url: "https://op-a.invalid" },
      { label: "B", url: "https://op-b.invalid" },
      { label: "C", url: "https://op-c.invalid" },
    ];
    const op = signControlOperation(SECRET, {
      type: "placement.assign",
      authorityEpoch: 3,
      opId: "op_failover_12345678",
      payload: { partitionKey: "p", writerNodeId: "node-a", ownershipEpoch: 3 },
    });
    const received: { url: string; opId: string }[] = [];
    let mode: "network" | "503" | "409" = "network";
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as { opId: string };
      received.push({ url: target, opId: body.opId });
      if (target.startsWith("https://op-a.invalid")) {
        if (mode === "network") throw new Error("primary_down");
        if (mode === "503") {
          return new Response(JSON.stringify({ ok: false, code: "DO_UNAVAILABLE" }), {
            status: 503,
          });
        }
        return new Response(JSON.stringify({ ok: false, code: "STALE_EPOCH" }), {
          status: 409,
        });
      }
      if (target.startsWith("https://op-b.invalid")) {
        return new Response(
          JSON.stringify({ ok: true, duplicate: false, result: { ok: true } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      throw new Error("should_not_reach_c");
    }) as typeof fetch;
    const aux = new AuxiliaryController({
      endpoints,
      signingKey: SECRET,
      fetchImpl,
      sleep: async () => undefined,
      random: () => 0.5,
    });
    const viaNetwork = await aux.signedOperationResilient(op, "A");
    expect(viaNetwork.ok).toBe(true);
    expect(viaNetwork.endpointLabel).toBe("B");
    expect(viaNetwork.failoverAttempts).toBe(2);
    expect(received.every((item) => item.opId === op.opId)).toBe(true);
    expect(received.some((item) => item.url.includes("op-c.invalid"))).toBe(false);

    received.length = 0;
    mode = "503";
    const via503 = await aux.signedOperationResilient(op, "A");
    expect(via503.ok).toBe(true);
    expect(via503.endpointLabel).toBe("B");
    expect(received.map((item) => item.url)).toEqual([
      "https://op-a.invalid/v1/op",
      "https://op-b.invalid/v1/op",
    ]);

    // A protocol-level 409 is returned directly: no failover loop.
    received.length = 0;
    mode = "409";
    const rejected = await aux.signedOperationResilient(op, "A");
    expect(rejected.ok).toBe(false);
    expect(rejected.code).toBe("STALE_EPOCH");
    expect(rejected.failoverAttempts).toBe(1);
    expect(received).toHaveLength(1);
  });

  it("opens an endpoint circuit after the failure threshold, skips it during cooldown and probes after cooldown", async () => {
    let now = 1_700_000_000_000;
    const endpoints: ControllerEndpoint[] = [
      { label: "A", url: "https://cb-a.invalid" },
      { label: "B", url: "https://cb-b.invalid" },
    ];
    let aCalls = 0;
    const fetchImpl = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target.startsWith("https://cb-a.invalid")) {
        aCalls += 1;
        throw new Error("a_down");
      }
      return new Response(JSON.stringify({ ok: true, endpoint: "B" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const aux = new AuxiliaryController({
      endpoints,
      signingKey: SECRET,
      fetchImpl,
      now: () => now,
      failureThreshold: 2,
      cooldownMs: 1_000,
      maxAttemptsPerEndpoint: 1,
      maxTotalAttempts: 4,
    });
    const op = signControlOperation(SECRET, {
      type: "placement.assign",
      authorityEpoch: 3,
      payload: { partitionKey: "p", writerNodeId: "n", ownershipEpoch: 3 },
    });
    const first = await aux.signedOperationResilient(op, "A");
    expect(first.ok).toBe(true);
    expect(first.endpointLabel).toBe("B");
    expect(aCalls).toBe(1);
    const second = await aux.signedOperationResilient(op, "A");
    expect(second.ok).toBe(true);
    expect(aCalls).toBe(2);
    expect(aux.circuitSnapshot().A?.open).toBe(true);

    // During cooldown A is skipped entirely (bounded health-check traffic).
    const during = await aux.signedOperationResilient(op, "A");
    expect(during.ok).toBe(true);
    expect(during.endpointLabel).toBe("B");
    expect(aCalls).toBe(2);
    expect(during.attemptLog).toContainEqual({ label: "A", code: "CIRCUIT_OPEN" });

    // After cooldown, one half-open probe is allowed; failure reopens it.
    now += 1_001;
    const probe = await aux.signedOperationResilient(op, "A");
    expect(probe.ok).toBe(true);
    expect(probe.endpointLabel).toBe("B");
    expect(aCalls).toBe(3);
    expect(aux.circuitSnapshot().A?.open).toBe(true);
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
