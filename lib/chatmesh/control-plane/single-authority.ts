import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * Single-authoritative control plane with safely fenced recovery (B85).
 *
 * There is exactly ONE durable authority state. Controllers never keep
 * authoritative local copies and never renew a lease locally. Every mutation
 * and lease renewal is transacted against the shared AuthorityStore (control
 * database row / Durable Object storage); a controller that cannot reach the
 * store fails closed.
 *
 * Consequences:
 * - Standbys cannot act on a stale lease copy: failover reads the durable
 *   store inside a transaction, so a newer renewal is always observed.
 * - An old authority cannot self-renew during a partition. If it is separated
 *   from the store it cannot mutate at all. If it can reach the store, a
 *   fenced failover increments the epoch in the same store; its next
 *   transaction sees the new authority/epoch and is rejected.
 * - Failover is accepted only for the named target, with a strictly higher
 *   epoch, and only after the old lease has expired plus bounded clock skew,
 *   unless the operator issues an explicit `forceFence` recovery (which is
 *   safe because all mutations are fenced by the shared store epoch).
 * - Two promotion requests race inside the store transaction: one wins.
 * - A restarted controller loads only from the store; it is standby after
 *   expiry until a new failover grant.
 *
 * This is a fenced single mutation authority, not an invented consensus
 * protocol.
 */

export type ControllerRole = "authority" | "standby";

export type AuthorityLease = {
  controllerId: string;
  epoch: number;
  fenceToken: string;
  grantedAt: number;
  expiresAt: number;
};

export type Placement = {
  partitionKey: string;
  writerNodeId: string;
  ownershipEpoch: number;
  assignedAt: number;
};

export type ControllerState = {
  controllerId: string;
  authority: AuthorityLease;
  version: number;
  placements: Record<string, Placement>;
  processed: Record<string, { at: number; response: Record<string, unknown> }>;
  updatedAt: number;
};

export type ControlOpType =
  | "placement.assign"
  | "placement.reconcile"
  | "epoch.advance"
  | "authority.failover"
  | "lease.acquire"
  | "lease.release"
  | "lease.grant"
  | "snapshot.update";

export type SignedOperation = {
  opId: string;
  type: ControlOpType;
  authorityEpoch: number;
  issuedAt: number;
  payload: Record<string, unknown>;
  signature: string;
};

export type OpResult =
  | {
      status: 200;
      ok: true;
      duplicate: boolean;
      result: Record<string, unknown>;
      authority: AuthorityLease;
      version: number;
    }
  | {
      status: 400 | 401 | 409 | 421 | 503;
      ok: false;
      code: string;
      authority?: AuthorityLease;
    };

export type ControllerOptions = {
  controllerId: string;
  signingKey: string;
  initialAuthorityController: string;
  initialEpoch?: number;
  leaseMs?: number;
  maxLeaseMs?: number;
  clockSkewMs?: number;
  now?: () => number;
  /** Shared durable authority store. Required for multi-controller safety. */
  store?: AuthorityStore;
  /** Bounded clock difference allowed between op timestamp and store clock. */
  opMaxSkewMs?: number;
};

/** Durable single source of authority. Transact is atomic/linearizable. */
export interface AuthorityStore {
  transact<T>(fn: (state: ControllerState, now: number) => T): T;
  peek(): { state: ControllerState; now: number };
}

export class InMemoryAuthorityStore implements AuthorityStore {
  private state: ControllerState;
  private readonly now: () => number;
  private readonly lock = { held: false };

  constructor(input: {
    controllerId: string;
    epoch?: number;
    leaseMs: number;
    now?: () => number;
  }) {
    this.now = input.now ?? (() => Date.now());
    const now = this.now();
    const epoch = input.epoch ?? 1;
    this.state = {
      controllerId: "shared",
      authority: {
        controllerId: input.controllerId,
        epoch,
        fenceToken: `bootstrap-${epoch}`,
        grantedAt: now,
        expiresAt: now + input.leaseMs,
      },
      version: 0,
      placements: {},
      processed: {},
      updatedAt: now,
    };
  }

  transact<T>(fn: (state: ControllerState, now: number) => T): T {
    if (this.lock.held) throw new Error("authority_store_reentrant");
    this.lock.held = true;
    try {
      // Clone-on-write boundary: a thrown decision never mutates state.
      const draft: ControllerState = {
        ...this.state,
        authority: { ...this.state.authority },
        placements: { ...this.state.placements },
        processed: { ...this.state.processed },
      };
      const result = fn(draft, this.now());
      this.state = draft;
      return result;
    } finally {
      this.lock.held = false;
    }
  }

  peek(): { state: ControllerState; now: number } {
    return {
      state: {
        ...this.state,
        authority: { ...this.state.authority },
        placements: { ...this.state.placements },
        processed: { ...this.state.processed },
      },
      now: this.now(),
    };
  }
}

/** Wraps a store and simulates a network partition from one controller. */
export class PartitionedAuthorityStore implements AuthorityStore {
  reachable = true;
  constructor(private readonly inner: AuthorityStore) {}
  transact<T>(fn: (state: ControllerState, now: number) => T): T {
    if (!this.reachable) throw new Error("authority_store_unreachable");
    return this.inner.transact(fn);
  }
  peek(): { state: ControllerState; now: number } {
    if (!this.reachable) throw new Error("authority_store_unreachable");
    return this.inner.peek();
  }
}

const OP_MAX_SKEW_DEFAULT = 120_000;
const PROCESSED_LIMIT = 500;

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

export function signOperation(
  signingKey: string,
  input: {
    opId?: string;
    type: ControlOpType;
    authorityEpoch: number;
    issuedAt?: number;
    payload: Record<string, unknown>;
  },
): SignedOperation {
  const opId = input.opId ?? randomUUID();
  const issuedAt = input.issuedAt ?? Date.now();
  const body = {
    opId,
    type: input.type,
    authorityEpoch: input.authorityEpoch,
    issuedAt,
    payload: input.payload,
  };
  const signature = createHmac("sha256", signingKey)
    .update(stableStringify(body))
    .digest("hex");
  return { ...body, signature };
}

function signatureValid(op: SignedOperation, signingKey: string): boolean {
  if (
    typeof op.opId !== "string" ||
    op.opId.length < 8 ||
    typeof op.issuedAt !== "number" ||
    !Number.isFinite(op.authorityEpoch) ||
    typeof op.signature !== "string"
  ) {
    return false;
  }
  const expected = createHmac("sha256", signingKey)
    .update(
      stableStringify({
        opId: op.opId,
        type: op.type,
        authorityEpoch: op.authorityEpoch,
        issuedAt: op.issuedAt,
        payload: op.payload,
      }),
    )
    .digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(op.signature, "hex");
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * One controller endpoint backed by the shared durable store. It holds no
 * mutable authority copy: every decision reads and writes the store inside a
 * transaction.
 */
export class SingleAuthorityController {
  readonly controllerId: string;
  private readonly signingKey: string;
  private readonly leaseMs: number;
  private readonly maxLeaseMs: number;
  private readonly skewMs: number;
  private readonly opMaxSkewMs: number;
  private readonly store: AuthorityStore;
  /** Optional local clock (used only to document bounded skew and snapshots). */
  private readonly localNow: () => number;

  constructor(options: ControllerOptions) {
    this.controllerId = options.controllerId;
    this.signingKey = options.signingKey;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.maxLeaseMs = options.maxLeaseMs ?? 120_000;
    this.skewMs = options.clockSkewMs ?? 2_000;
    this.opMaxSkewMs = options.opMaxSkewMs ?? OP_MAX_SKEW_DEFAULT;
    this.localNow = options.now ?? (() => Date.now());
    this.store =
      options.store ??
      new InMemoryAuthorityStore({
        controllerId: options.initialAuthorityController,
        epoch: options.initialEpoch ?? 1,
        leaseMs: this.leaseMs,
        now: this.localNow,
      });
  }

  /** Authoritative snapshot read from the shared store (never a stale copy). */
  snapshot(): {
    controllerId: string;
    authority: AuthorityLease;
    version: number;
    placements: Record<string, Placement>;
  } {
    const { state } = this.store.peek();
    return {
      controllerId: this.controllerId,
      authority: { ...state.authority },
      version: state.version,
      placements: { ...state.placements },
    };
  }

  /** Checks store-backed mutation authority right now. */
  mutationAuthority(now?: number): { ok: true } | { ok: false; code: string } {
    try {
      const { state, now: storeNow } = this.store.peek();
      return this.checkAuthority(state, storeNow, now);
    } catch {
      return { ok: false, code: "AUTHORITY_STORE_UNAVAILABLE" };
    }
  }

  private checkAuthority(
    state: ControllerState,
    storeNow: number,
    explicitNow?: number,
  ): { ok: true } | { ok: false; code: string } {
    const now = explicitNow ?? storeNow;
    const authority = state.authority;
    if (authority.controllerId !== this.controllerId) {
      return { ok: false, code: "NOT_AUTHORITY" };
    }
    if (now > authority.expiresAt + this.skewMs) {
      return { ok: false, code: "AUTHORITY_LEASE_EXPIRED" };
    }
    return { ok: true };
  }

  /**
   * Explicit store-backed lease renewal. Fenced: fails if the store authority
   * changed or expired, and fails closed if the store is unreachable. There is
   * no local renewal path.
   */
  renewLease(): { ok: true; authority: AuthorityLease } | { ok: false; code: string } {
    try {
      return this.store.transact((state, storeNow) => {
        const check = this.checkAuthority(state, storeNow);
        if (!check.ok) return { ok: false as const, code: check.code };
        const nextExpiry = Math.min(
          state.authority.grantedAt + this.maxLeaseMs,
          Math.max(state.authority.expiresAt, storeNow + this.leaseMs),
        );
        if (nextExpiry > state.authority.expiresAt) {
          state.authority = { ...state.authority, expiresAt: nextExpiry };
          state.version += 1;
          state.updatedAt = storeNow;
        }
        return { ok: true as const, authority: { ...state.authority } };
      });
    } catch {
      return { ok: false, code: "AUTHORITY_STORE_UNAVAILABLE" };
    }
  }

  /** Direct mutation endpoint, equivalent to POST /v1/op on the worker. */
  execute(op: SignedOperation): OpResult {
    if (!signatureValid(op, this.signingKey)) {
      return { status: 401, ok: false, code: "BAD_SIGNATURE" };
    }
    try {
      return this.store.transact((state, storeNow) => {
        if (Math.abs(storeNow - op.issuedAt) > this.opMaxSkewMs) {
          return { status: 401, ok: false, code: "OP_EXPIRED" } as OpResult;
        }
        const replay = state.processed[op.opId];
        if (replay) {
          return {
            status: 200,
            ok: true,
            duplicate: true,
            result: replay.response,
            authority: { ...state.authority },
            version: state.version,
          } as OpResult;
        }

        if (op.type === "authority.failover") {
          return this.failover(state, storeNow, op);
        }

        const authorityCheck = this.checkAuthority(state, storeNow);
        if (!authorityCheck.ok) {
          return {
            status: authorityCheck.code === "NOT_AUTHORITY" ? 421 : 409,
            ok: false,
            code: authorityCheck.code,
            authority: { ...state.authority },
          } as OpResult;
        }
        if (op.authorityEpoch !== state.authority.epoch) {
          return {
            status: 409,
            ok: false,
            code:
              op.authorityEpoch < state.authority.epoch
                ? "STALE_EPOCH"
                : "EPOCH_MISMATCH",
            authority: { ...state.authority },
          } as OpResult;
        }

        let response: Record<string, unknown>;
        if (op.type === "placement.assign") {
          const partitionKey = String(op.payload.partitionKey ?? "");
          const writerNodeId = String(op.payload.writerNodeId ?? "");
          const ownershipEpoch = Number(op.payload.ownershipEpoch);
          if (!partitionKey || !writerNodeId || !Number.isFinite(ownershipEpoch)) {
            return { status: 400, ok: false, code: "BAD_PLACEMENT" };
          }
          if (ownershipEpoch > state.authority.epoch) {
            return { status: 409, ok: false, code: "EPOCH_AHEAD_OF_AUTHORITY" };
          }
          const existing = state.placements[partitionKey];
          if (existing && ownershipEpoch <= existing.ownershipEpoch) {
            return { status: 409, ok: false, code: "STALE_OWNERSHIP" };
          }
          state.placements[partitionKey] = {
            partitionKey,
            writerNodeId,
            ownershipEpoch,
            assignedAt: storeNow,
          };
          response = { placement: state.placements[partitionKey] };
        } else if (op.type === "epoch.advance") {
          const next = Number(op.payload.authorityEpoch ?? op.authorityEpoch);
          if (!Number.isFinite(next) || next <= state.authority.epoch) {
            return { status: 409, ok: false, code: "EPOCH_NOT_ADVANCED" };
          }
          state.authority = { ...state.authority, epoch: next };
          response = { authorityEpoch: next };
        } else if (op.type === "lease.grant") {
          // Operator-signed bounded grant. It can extend/issue the authority
          // lease only while the requesting controller is still authority and
          // within the max lease window.
          const holder = String(op.payload.holderId ?? "");
          if (holder !== this.controllerId) {
            return { status: 409, ok: false, code: "LEASE_HOLDER_MISMATCH" };
          }
          const expiresAt = Number(op.payload.expiresAt);
          if (!Number.isFinite(expiresAt) || expiresAt <= storeNow) {
            return { status: 400, ok: false, code: "BAD_LEASE_GRANT" };
          }
          if (expiresAt > storeNow + this.maxLeaseMs) {
            return { status: 409, ok: false, code: "LEASE_GRANT_TOO_LONG" };
          }
          state.authority = {
            ...state.authority,
            expiresAt: Math.max(state.authority.expiresAt, expiresAt),
          };
          response = { authority: { ...state.authority } };
        } else if (op.type === "snapshot.update") {
          const incomingVersion = Number(op.payload.version);
          if (!Number.isFinite(incomingVersion) || incomingVersion <= state.version) {
            return { status: 409, ok: false, code: "STALE_VERSION" };
          }
          state.version = Math.trunc(incomingVersion);
          response = { version: state.version };
        } else if (op.type === "placement.reconcile") {
          const incoming = Array.isArray(op.payload.placements)
            ? op.payload.placements
            : [];
          let changed = 0;
          for (const item of incoming) {
            const entry = item as Partial<Placement>;
            if (
              typeof entry.partitionKey !== "string" ||
              typeof entry.writerNodeId !== "string"
            )
              continue;
            const epoch = Number(entry.ownershipEpoch);
            if (!Number.isFinite(epoch) || epoch > state.authority.epoch) continue;
            const existing = state.placements[entry.partitionKey];
            if (existing && epoch <= existing.ownershipEpoch) continue;
            state.placements[entry.partitionKey] = {
              partitionKey: entry.partitionKey,
              writerNodeId: entry.writerNodeId,
              ownershipEpoch: epoch,
              assignedAt: storeNow,
            };
            changed += 1;
          }
          response = { changed, version: state.version };
        } else if (op.type === "lease.acquire" || op.type === "lease.release") {
          response = {
            lease: op.type === "lease.acquire" ? String(op.payload.holderId ?? "") : null,
          };
        } else {
          return { status: 400, ok: false, code: "UNKNOWN_OP" };
        }

        state.version += 1;
        state.updatedAt = storeNow;
        state.processed[op.opId] = { at: storeNow, response };
        pruneProcessed(state);
        return {
          status: 200,
          ok: true,
          duplicate: false,
          result: response,
          authority: { ...state.authority },
          version: state.version,
        } as OpResult;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: 503,
        ok: false,
        code:
          message === "authority_store_unreachable" ||
          message === "authority_store_reentrant"
            ? "AUTHORITY_STORE_UNAVAILABLE"
            : "AUTHORITY_STORE_ERROR",
      };
    }
  }

  private failover(
    state: ControllerState,
    storeNow: number,
    op: SignedOperation,
  ): OpResult {
    const target = String(op.payload.toController ?? "");
    const nextEpoch = Number(op.payload.epoch);
    const forceFence = op.payload.forceFence === true;
    if (!target || !Number.isFinite(nextEpoch)) {
      return { status: 400, ok: false, code: "BAD_FAILOVER" };
    }
    if (target !== this.controllerId) {
      return {
        status: 409,
        ok: false,
        code: "FAILOVER_TARGET_MISMATCH",
        authority: { ...state.authority },
      };
    }
    const old = state.authority;
    if (nextEpoch <= old.epoch) {
      return { status: 409, ok: false, code: "EPOCH_NOT_ADVANCED" };
    }
    if (op.authorityEpoch < old.epoch) {
      return { status: 409, ok: false, code: "STALE_EPOCH" };
    }
    // Normal failover requires the old lease to have expired according to the
    // durable store clock plus bounded skew. Stale standby copies are never
    // consulted. Explicit forceFence recovery is fenced by the epoch bump in
    // the same store transaction, so the old authority is rejected on its next
    // store transaction even if it still believes its lease is valid.
    if (!forceFence && storeNow <= old.expiresAt + this.skewMs) {
      return {
        status: 409,
        ok: false,
        code: "OLD_AUTHORITY_LEASE_ACTIVE",
        authority: { ...old },
      };
    }
    const requestedExpiry = Number(op.payload.leaseExpiresAt);
    const leaseExpiresAt =
      Number.isFinite(requestedExpiry) && requestedExpiry > storeNow
        ? Math.min(requestedExpiry, storeNow + this.maxLeaseMs)
        : storeNow + this.leaseMs;
    state.authority = {
      controllerId: this.controllerId,
      epoch: nextEpoch,
      fenceToken: randomUUID(),
      grantedAt: storeNow,
      expiresAt: leaseExpiresAt,
    };
    state.version += 1;
    state.updatedAt = storeNow;
    const response = {
      authority: { ...state.authority },
      forceFence,
      fencedOldEpoch: old.epoch,
    };
    state.processed[op.opId] = { at: storeNow, response };
    pruneProcessed(state);
    return {
      status: 200,
      ok: true,
      duplicate: false,
      result: response,
      authority: { ...state.authority },
      version: state.version,
    };
  }

  /** Read-only snapshot for standbys and clients. */
  readSnapshot(now?: number): {
    controllerId: string;
    role: ControllerRole;
    authority: AuthorityLease | null;
    authorityActive: boolean;
    version: number;
    placements: Record<string, Placement>;
    updatedAt: number;
    storeNow: number;
    localClockSkewMs: number;
    storeUnavailable?: boolean;
  } {
    try {
      const { state, now: storeNow } = this.store.peek();
      const checkedNow = now ?? storeNow;
      const leaseActive = checkedNow <= state.authority.expiresAt + this.skewMs;
      const role: ControllerRole =
        state.authority.controllerId === this.controllerId && leaseActive
          ? "authority"
          : "standby";
      return {
        controllerId: this.controllerId,
        role,
        authority: { ...state.authority },
        authorityActive: leaseActive,
        version: state.version,
        placements: { ...state.placements },
        updatedAt: state.updatedAt,
        storeNow,
        localClockSkewMs: Math.abs(this.localNow() - storeNow),
      };
    } catch {
      return {
        controllerId: this.controllerId,
        role: "standby" as ControllerRole,
        authority: null,
        authorityActive: false,
        version: 0,
        placements: {},
        updatedAt: 0,
        storeNow: 0,
        localClockSkewMs: 0,
        storeUnavailable: true,
      };
    }
  }
}

function pruneProcessed(state: ControllerState): void {
  const entries = Object.entries(state.processed);
  if (entries.length <= PROCESSED_LIMIT) return;
  entries.sort((a, b) => a[1].at - b[1].at);
  state.processed = Object.fromEntries(entries.slice(entries.length - PROCESSED_LIMIT));
}
