/**
 * Durable single-authority state machine for the Cloudflare control-plane
 * Durable Object (B85). Kept free of `cloudflare:workers` imports so it can be
 * unit-tested in Node. The DO persists one authoritative state object and runs
 * every accepted operation through `applyOperation` inside a single storage
 * transaction. Controllers never keep authoritative local lease copies.
 */

export const DEFAULTS = {
  opMaxSkewMs: 120_000,
  clockSkewMs: 2_000,
  leaseMs: 30_000,
  maxLeaseMs: 120_000,
  processedLimit: 500,
};

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

export function createInitialState(now, controllerId, leaseMs = DEFAULTS.leaseMs) {
  const epoch = 1;
  const fenceToken =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `bootstrap-${now}`;
  return {
    authorityEpoch: epoch,
    version: 0,
    payload: {
      registry: {},
      providers: {},
      quotaReservations: {},
      placements: {},
      circuitBreakers: {},
      config: {},
    },
    authority: {
      controllerId,
      epoch,
      fenceToken,
      grantedAt: now,
      expiresAt: now + leaseMs,
    },
    lease: null,
    processed: {},
    updatedAt: new Date(now).toISOString(),
  };
}

function newToken(now) {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `token-${now}-${Math.random().toString(36).slice(2)}`;
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

/** Adds JSON-Schema-like structural invariants when loading persisted state. */
export function normalizeState(state, now, controllerId) {
  if (!state || typeof state !== "object") return createInitialState(now, controllerId);
  const next = cloneState(state);
  if (!next.authority) {
    // Migration from an older DO layout: existing non-empty state is NOT
    // assumed to be owned by the loader. It starts fenced (expired) until an
    // explicit signed failover/grant advances the epoch.
    const isFresh = Number(next.version ?? 0) === 0;
    next.authority = {
      controllerId: isFresh
        ? controllerId
        : String(next.authorityControllerId ?? controllerId),
      epoch: Math.max(1, Number(next.authorityEpoch ?? 1)),
      fenceToken: isFresh ? newToken(now) : "uninitialized-pre-b85",
      grantedAt: isFresh ? now : 0,
      expiresAt: isFresh ? now + DEFAULTS.leaseMs : 0,
    };
  }
  next.authorityEpoch = Number(next.authority.epoch);
  next.version = Number(next.version ?? 0);
  next.processed =
    next.processed && typeof next.processed === "object" ? next.processed : {};
  next.payload = next.payload && typeof next.payload === "object" ? next.payload : {};
  for (const key of [
    "registry",
    "providers",
    "quotaReservations",
    "placements",
    "circuitBreakers",
    "config",
  ]) {
    if (!next.payload[key] || typeof next.payload[key] !== "object")
      next.payload[key] = {};
  }
  return next;
}

function publicState(state, now, policy, controllerId) {
  const leaseActive = now <= Number(state.authority.expiresAt) + policy.clockSkewMs;
  return {
    authorityEpoch: Number(state.authority.epoch),
    version: state.version,
    authority: { ...state.authority },
    leaseActive,
    role: state.authority.controllerId === controllerId ? "authority" : "standby",
    updatedAt: state.updatedAt,
  };
}

/**
 * Applies one already-signature-verified operation atomically to `state`.
 * The caller holds the DO storage transaction; this function mutates state
 * only for accepted operations and returns the HTTP-like result.
 */
export function applyOperation(state, controllerId, op, now, policyInput = {}) {
  const policy = { ...DEFAULTS, ...policyInput };
  const fail = (code, status = 409, extra = {}) => ({
    status,
    body: {
      ok: false,
      code,
      ...extra,
      state: publicState(state, now, policy, controllerId),
    },
  });
  const ok = (result, duplicate = false) => {
    state.updatedAt = new Date(now).toISOString();
    state.authorityEpoch = Number(state.authority.epoch);
    return {
      status: 200,
      body: {
        ok: true,
        duplicate,
        result,
        state: publicState(state, now, policy, controllerId),
        authority: { ...state.authority },
        version: state.version,
      },
    };
  };

  if (!op || typeof op !== "object") return fail("BAD_ENVELOPE", 400);
  const { opId, type, issuedAt, payload = {}, signature } = op;
  const authorityEpoch = Number(op.authorityEpoch);
  if (
    typeof opId !== "string" ||
    opId.length < 8 ||
    opId.length > 120 ||
    typeof type !== "string" ||
    typeof issuedAt !== "number" ||
    !Number.isFinite(authorityEpoch) ||
    typeof signature !== "string"
  ) {
    return fail("BAD_ENVELOPE", 400);
  }
  if (Math.abs(now - issuedAt) > policy.opMaxSkewMs) return fail("OP_EXPIRED", 401);

  const replay = state.processed[opId];
  if (replay) return ok(replay.response, true);

  const authority = state.authority;
  const isAuthority =
    authority.controllerId === controllerId &&
    now <= Number(authority.expiresAt) + policy.clockSkewMs;

  if (type === "authority.failover") {
    const target = String(payload.toController ?? "");
    const nextEpoch = Number(payload.epoch);
    const forceFence = payload.forceFence === true;
    if (!target || !Number.isFinite(nextEpoch)) return fail("BAD_FAILOVER", 400);
    if (target !== controllerId) return fail("FAILOVER_TARGET_MISMATCH");
    if (nextEpoch <= Number(authority.epoch)) return fail("EPOCH_NOT_ADVANCED");
    if (authorityEpoch < Number(authority.epoch)) return fail("STALE_EPOCH");
    // B92: a secondary/observer staging controller pauses automatic authority
    // changes. Only an explicitly signed forceFence recovery may change
    // ownership; there is no unverified consensus or automatic promotion.
    if (policy.operatorFencedOnly && !forceFence) {
      return fail("AUTHORITY_CHANGES_PAUSED_REQUIRES_FENCED_RECOVERY", 409, {
        authority: { ...authority },
      });
    }
    if (!forceFence && now <= Number(authority.expiresAt) + policy.clockSkewMs) {
      return fail("OLD_AUTHORITY_LEASE_ACTIVE", 409, {
        authority: { ...authority },
      });
    }
    const requested = Number(payload.leaseExpiresAt);
    const expiresAt =
      Number.isFinite(requested) && requested > now
        ? Math.min(requested, now + policy.maxLeaseMs)
        : now + policy.leaseMs;
    const oldEpoch = Number(authority.epoch);
    state.authority = {
      controllerId,
      epoch: nextEpoch,
      fenceToken: newToken(now),
      grantedAt: now,
      expiresAt,
    };
    state.lease = {
      holderId: controllerId,
      authorityEpoch: nextEpoch,
      expiresAt,
    };
    state.authorityEpoch = nextEpoch;
    state.version += 1;
    const response = {
      authority: { ...state.authority },
      forceFence,
      fencedOldEpoch: oldEpoch,
    };
    state.processed[opId] = { at: now, type, response };
    pruneProcessed(state, policy.processedLimit);
    return ok(response);
  }

  // Signed replica catch-up: standbys accept a newer authoritative snapshot
  // and converge without gaining any write authority. This makes recovery of
  // a controller that was offline possible; it never grants mutation rights.
  const isSnapshotUpdate = type === "snapshot.update";
  let replicatedVersion = 0;
  const PAYLOAD_KEYS = [
    "registry",
    "providers",
    "quotaReservations",
    "placements",
    "circuitBreakers",
    "config",
  ];
  if (isSnapshotUpdate) {
    if (authorityEpoch < Number(authority.epoch)) {
      return fail("STALE_EPOCH", 409, { authority: { ...authority } });
    }
    const rv = Number(payload.replicatedVersion);
    if (!Number.isFinite(rv) || rv < 0) {
      return fail("BAD_REPLICATED_VERSION", 400);
    }
    replicatedVersion = Math.trunc(rv);
    if (authorityEpoch === Number(authority.epoch)) {
      if (replicatedVersion < state.version) {
        return fail("STALE_SNAPSHOT_VERSION", 409, {
          authority: { ...authority },
          version: state.version,
        });
      }
      if (replicatedVersion === state.version) {
        let same = true;
        for (const key of PAYLOAD_KEYS) {
          const incoming =
            payload[key] && typeof payload[key] === "object" ? payload[key] : {};
          if (
            stableStringify(cloneState(incoming)) !==
            stableStringify(state.payload[key] ?? {})
          ) {
            same = false;
            break;
          }
        }
        if (!same) {
          return fail("SNAPSHOT_CONFLICT", 409, { authority: { ...authority } });
        }
      }
    }
  }

  if (!isAuthority && !isSnapshotUpdate) {
    return fail(
      authority.controllerId !== controllerId
        ? "NOT_AUTHORITY"
        : "AUTHORITY_LEASE_EXPIRED",
      authority.controllerId !== controllerId ? 421 : 409,
      { authority: { ...authority } },
    );
  }
  // Replication/failover status written by the DO while it had authority.
  if (type === "reconcile" || type === "snapshot.get") {
    const response = { authority: { ...state.authority }, version: state.version };
    return ok(response);
  }
  if (!isSnapshotUpdate) {
    if (authorityEpoch !== Number(authority.epoch)) {
      return fail(
        authorityEpoch < Number(authority.epoch) ? "STALE_EPOCH" : "EPOCH_MISMATCH",
        409,
        { authority: { ...authority } },
      );
    }
    if (
      typeof payload.fenceToken === "string" &&
      payload.fenceToken !== authority.fenceToken
    ) {
      return fail("STALE_FENCE_TOKEN", 409, { authority: { ...authority } });
    }
  }

  let response;

  if (type === "snapshot.update") {
    // Replicated authoritative snapshot replaces maps exactly; never grants
    // authority. A higher signed epoch fences any stale local lease so a
    // controller that missed a failover cannot keep mutating.
    if (authorityEpoch > Number(authority.epoch)) {
      state.authority = {
        ...authority,
        controllerId: null,
        epoch: authorityEpoch,
        expiresAt: 0,
      };
      state.lease = null;
    }
    const replaced = {};
    for (const key of PAYLOAD_KEYS) {
      const value = payload[key];
      replaced[key] = value && typeof value === "object" ? cloneState(value) : {};
    }
    state.payload = replaced;
    const rv = Number(payload.replicatedVersion);
    if (Number.isFinite(rv) && rv > 0) replicatedVersion = Math.trunc(rv);
    response = { applied: true, authorityEpoch: Number(authority.epoch) };
  } else if (type === "epoch.advance") {
    const nextEpoch = Number(payload.authorityEpoch ?? authorityEpoch);
    if (!Number.isFinite(nextEpoch) || nextEpoch <= Number(authority.epoch)) {
      return fail("EPOCH_NOT_ADVANCED");
    }
    state.authority = { ...authority, epoch: nextEpoch };
    state.authorityEpoch = nextEpoch;
    response = { authorityEpoch: nextEpoch };
  } else if (type === "lease.grant" || type === "lease.renew") {
    const holder = String(payload.holderId ?? controllerId);
    if (holder !== controllerId || holder !== authority.controllerId) {
      return fail("LEASE_HOLDER_MISMATCH");
    }
    let expiresAt;
    if (type === "lease.grant" && Number.isFinite(Number(payload.expiresAt))) {
      expiresAt = Number(payload.expiresAt);
      if (expiresAt <= now || expiresAt > now + policy.maxLeaseMs) {
        return fail("BAD_LEASE_GRANT", 409);
      }
    } else {
      const ttl = Math.max(5, Number(payload.ttlSeconds ?? policy.leaseMs / 1000));
      expiresAt = Math.min(
        Number(authority.grantedAt) + policy.maxLeaseMs,
        Math.max(Number(authority.expiresAt), now + ttl * 1000),
      );
    }
    state.authority = {
      ...authority,
      expiresAt: Math.max(Number(authority.expiresAt), expiresAt),
    };
    state.lease = {
      holderId: controllerId,
      authorityEpoch: Number(state.authority.epoch),
      expiresAt: state.authority.expiresAt,
    };
    response = { authority: { ...state.authority } };
  } else if (type === "lease.acquire") {
    // Explicit operator-signed grant to acquire authority when no lease is
    // active is handled as a higher-epoch failover; plain lease.acquire cannot
    // silently take over an active authority.
    return fail("USE_SIGNED_FAILOVER", 409);
  } else if (type === "lease.release") {
    state.authority = {
      ...authority,
      expiresAt: Math.min(Number(authority.expiresAt), now),
    };
    state.lease = null;
    response = { released: true };
  } else if (type === "placement.assign") {
    const partitionKey = payload.partitionKey;
    const writerNodeId = payload.writerNodeId;
    const ownershipEpoch = Number(payload.ownershipEpoch);
    if (
      typeof partitionKey !== "string" ||
      !partitionKey ||
      typeof writerNodeId !== "string" ||
      !writerNodeId ||
      !Number.isFinite(ownershipEpoch)
    ) {
      return fail("BAD_PLACEMENT", 400);
    }
    if (ownershipEpoch > Number(authority.epoch)) {
      return fail("EPOCH_AHEAD_OF_AUTHORITY", 409);
    }
    const existing = state.payload.placements[partitionKey];
    if (existing && ownershipEpoch <= Number(existing.ownershipEpoch ?? 0)) {
      return fail("STALE_OWNERSHIP", 409, { existing });
    }
    state.payload.placements[partitionKey] = {
      partitionKey,
      writerNodeId,
      ownershipEpoch,
      assignedAt: new Date(now).toISOString(),
    };
    response = { placement: state.payload.placements[partitionKey] };
  } else if (type === "placement.reconcile") {
    const incoming = Array.isArray(payload.placements) ? payload.placements : [];
    let changed = 0;
    for (const item of incoming) {
      if (
        !item ||
        typeof item.partitionKey !== "string" ||
        typeof item.writerNodeId !== "string"
      ) {
        continue;
      }
      const epoch = Number(item.ownershipEpoch);
      if (!Number.isFinite(epoch) || epoch > Number(authority.epoch)) continue;
      const existing = state.payload.placements[item.partitionKey];
      if (existing && epoch <= Number(existing.ownershipEpoch ?? 0)) continue;
      state.payload.placements[item.partitionKey] = {
        partitionKey: item.partitionKey,
        writerNodeId: item.writerNodeId,
        ownershipEpoch: epoch,
        assignedAt: new Date(now).toISOString(),
      };
      changed += 1;
    }
    response = { changed, version: state.version };
  } else if (type === "registry.update") {
    const nodeId = payload.nodeId;
    if (typeof nodeId !== "string" || !nodeId) return fail("BAD_REGISTRY_UPDATE", 400);
    const existing = state.payload.registry[nodeId] ?? {};
    state.payload.registry[nodeId] = {
      ...existing,
      ...(payload.patch ?? {}),
      updatedAt: new Date(now).toISOString(),
    };
    response = { nodeId, registry: state.payload.registry[nodeId] };
  } else if (type === "breaker.set") {
    const providerId = payload.providerId;
    const breakerState = payload.state;
    if (typeof providerId !== "string" || !["open", "closed"].includes(breakerState)) {
      return fail("BAD_BREAKER", 400);
    }
    state.payload.circuitBreakers[providerId] = {
      state: breakerState,
      reason: typeof payload.reason === "string" ? payload.reason.slice(0, 200) : null,
      updatedAt: new Date(now).toISOString(),
    };
    response = { providerId, breaker: state.payload.circuitBreakers[providerId] };
  } else if (type === "quota.reserve") {
    const providerId = payload.providerId;
    const amount = Number(payload.amount ?? 0);
    if (typeof providerId !== "string" || !Number.isFinite(amount) || amount < 0) {
      return fail("BAD_RESERVATION", 400);
    }
    const current = state.payload.quotaReservations[providerId] ?? {
      limit: Number(payload.limit ?? 0),
      reserved: 0,
      reservations: {},
    };
    const limit = Number.isFinite(Number(payload.limit))
      ? Number(payload.limit)
      : Number(current.limit ?? 0);
    if (current.reserved + amount > limit) {
      return fail("INSUFFICIENT_BUDGET", 409, { reserved: current.reserved, limit });
    }
    const reservationId =
      typeof payload.reservationId === "string" ? payload.reservationId : opId;
    const nextReserved = current.reserved + amount;
    state.payload.quotaReservations[providerId] = {
      limit,
      reserved: nextReserved,
      reservations: {
        ...(current.reservations ?? {}),
        [reservationId]: { amount, createdAt: new Date(now).toISOString() },
      },
    };
    response = { providerId, reservationId, reserved: nextReserved, limit };
  } else if (type === "admit") {
    const providerId = payload.providerId;
    if (typeof providerId !== "string") return fail("BAD_ADMISSION", 400);
    const breaker = state.payload.circuitBreakers[providerId];
    if (breaker?.state === "open") {
      return fail("CIRCUIT_OPEN", 200, { admitted: false });
    }
    const quota = state.payload.quotaReservations[providerId];
    const requested = Number(payload.amount ?? 1);
    if (quota && quota.reserved + requested > quota.limit) {
      return fail("QUOTA_EXHAUSTED", 200, {
        admitted: false,
        reserved: quota.reserved,
        limit: quota.limit,
      });
    }
    response = {
      admitted: true,
      providerId,
      reserved: quota?.reserved ?? 0,
      limit: quota?.limit ?? null,
    };
  } else {
    return fail("UNKNOWN_OP", 400);
  }

  state.version = Math.max(state.version + 1, replicatedVersion);
  state.authorityEpoch = Number(state.authority.epoch);
  state.processed[opId] = { at: now, type, response };
  pruneProcessed(state, policy.processedLimit);
  return ok(response);
}

function pruneProcessed(state, limit) {
  const entries = Object.entries(state.processed ?? {});
  if (entries.length <= limit) return;
  entries.sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0));
  state.processed = Object.fromEntries(entries.slice(entries.length - limit));
}

/** Signed snapshot body used by GET /v1/snapshot (worker computes HMAC). */
export function snapshotBody(state, env, now) {
  const leaseActive = now <= Number(state.authority.expiresAt) + DEFAULTS.clockSkewMs;
  return {
    account: env.ACCOUNT_LABEL ?? "unknown",
    controller: env.WORKER_NAME ?? "control",
    authorityEpoch: Number(state.authority.epoch),
    version: state.version,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30_000).toISOString(),
    payload: state.payload,
    authority: { ...state.authority },
    lease:
      state.lease && state.lease.expiresAt > now
        ? state.lease
        : leaseActive
          ? {
              holderId: state.authority.controllerId,
              authorityEpoch: Number(state.authority.epoch),
              expiresAt: Number(state.authority.expiresAt),
            }
          : null,
    updatedAt: state.updatedAt,
  };
}
