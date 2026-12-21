import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * Single-authoritative control plane with safely fenced failover.
 *
 * This is intentionally NOT a consensus protocol. There is exactly one
 * authoritative controller at a time. Every controller has a short renewable
 * authority lease. A standby rejects all mutations while it is not the
 * authority. A designated standby can take over only through a signed
 * `authority.failover` operation with a strictly higher authority epoch, sent
 * by the operator, and only after the previous authority's lease has expired.
 * Once the old authority's lease expires it rejects mutations locally, which
 * fences the old controller even if it is still reachable. Clock skew is
 * covered by waiting out the full lease and a bounded skew allowance.
 *
 * This module is the durable state machine used by the deployed controller
 * worker and by direct-endpoint tests. It performs signature validation,
 * replay protection, lease and epoch checks at each mutation endpoint.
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
};

const OP_MAX_SKEW_MS = 120_000;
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
 * One durable controller endpoint. Each controller has its own state; no
 * shared mutable state exists between instances, matching isolated Durable
 * Objects. Mutations are accepted only by the controller named in the current
 * authority lease, while that lease is valid.
 */
export class SingleAuthorityController {
  readonly controllerId: string;
  private readonly signingKey: string;
  private readonly leaseMs: number;
  private readonly maxLeaseMs: number;
  private readonly skewMs: number;
  private readonly now: () => number;
  private readonly state: ControllerState;

  constructor(options: ControllerOptions) {
    this.controllerId = options.controllerId;
    this.signingKey = options.signingKey;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.maxLeaseMs = options.maxLeaseMs ?? 120_000;
    this.skewMs = options.clockSkewMs ?? 2_000;
    this.now = options.now ?? (() => Date.now());
    const now = this.now();
    const initialEpoch = options.initialEpoch ?? 1;
    this.state = {
      controllerId: options.controllerId,
      authority: {
        controllerId: options.initialAuthorityController,
        epoch: initialEpoch,
        fenceToken: `bootstrap-${initialEpoch}`,
        grantedAt: now,
        expiresAt: now + this.leaseMs,
      },
      version: 0,
      placements: {},
      processed: {},
      updatedAt: now,
    };
  }

  snapshot(): {
    controllerId: string;
    authority: AuthorityLease;
    version: number;
    placements: Record<string, Placement>;
  } {
    return {
      controllerId: this.controllerId,
      authority: { ...this.state.authority },
      version: this.state.version,
      placements: { ...this.state.placements },
    };
  }

  /** Checks whether this controller may mutate right now. */
  mutationAuthority(now = this.now()): { ok: true } | { ok: false; code: string } {
    const authority = this.state.authority;
    if (authority.controllerId !== this.controllerId) {
      return { ok: false, code: "NOT_AUTHORITY" };
    }
    if (now > authority.expiresAt + this.skewMs) {
      return { ok: false, code: "AUTHORITY_LEASE_EXPIRED" };
    }
    return { ok: true };
  }

  private renewAuthority(): void {
    const now = this.now();
    const authority = this.state.authority;
    if (
      authority.controllerId === this.controllerId &&
      now + this.leaseMs > authority.expiresAt
    ) {
      this.state.authority = { ...authority, expiresAt: now + this.leaseMs };
    }
  }

  /** Direct mutation endpoint, equivalent to POST /v1/op on the worker. */
  execute(op: SignedOperation): OpResult {
    const now = this.now();
    if (!signatureValid(op, this.signingKey)) {
      return { status: 401, ok: false, code: "BAD_SIGNATURE" };
    }
    if (Math.abs(now - op.issuedAt) > OP_MAX_SKEW_MS) {
      return { status: 401, ok: false, code: "OP_EXPIRED" };
    }
    const replay = this.state.processed[op.opId];
    if (replay) {
      return {
        status: 200,
        ok: true,
        duplicate: true,
        result: replay.response,
        authority: { ...this.state.authority },
        version: this.state.version,
      };
    }

    if (op.type === "authority.failover") {
      return this.failover(op, now);
    }

    const authorityCheck = this.mutationAuthority(now);
    if (!authorityCheck.ok) {
      return {
        status: authorityCheck.code === "NOT_AUTHORITY" ? 421 : 409,
        ok: false,
        code: authorityCheck.code,
        authority: { ...this.state.authority },
      };
    }
    if (op.authorityEpoch !== this.state.authority.epoch) {
      return {
        status: 409,
        ok: false,
        code:
          op.authorityEpoch < this.state.authority.epoch
            ? "STALE_EPOCH"
            : "EPOCH_MISMATCH",
        authority: { ...this.state.authority },
      };
    }

    let response: Record<string, unknown>;
    if (op.type === "placement.assign") {
      const partitionKey = String(op.payload.partitionKey ?? "");
      const writerNodeId = String(op.payload.writerNodeId ?? "");
      const ownershipEpoch = Number(op.payload.ownershipEpoch);
      if (!partitionKey || !writerNodeId || !Number.isFinite(ownershipEpoch)) {
        return { status: 400, ok: false, code: "BAD_PLACEMENT" };
      }
      if (ownershipEpoch > this.state.authority.epoch) {
        return { status: 409, ok: false, code: "EPOCH_AHEAD_OF_AUTHORITY" };
      }
      const existing = this.state.placements[partitionKey];
      if (existing && ownershipEpoch <= existing.ownershipEpoch) {
        return { status: 409, ok: false, code: "STALE_OWNERSHIP" };
      }
      this.state.placements[partitionKey] = {
        partitionKey,
        writerNodeId,
        ownershipEpoch,
        assignedAt: now,
      };
      response = { placement: this.state.placements[partitionKey] };
    } else if (op.type === "epoch.advance") {
      const next = Number(op.payload.authorityEpoch ?? op.authorityEpoch);
      if (!Number.isFinite(next) || next <= this.state.authority.epoch) {
        return { status: 409, ok: false, code: "EPOCH_NOT_ADVANCED" };
      }
      this.state.authority = { ...this.state.authority, epoch: next };
      response = { authorityEpoch: next };
    } else if (op.type === "snapshot.update") {
      const incomingVersion = Number(op.payload.version);
      if (!Number.isFinite(incomingVersion) || incomingVersion <= this.state.version) {
        return { status: 409, ok: false, code: "STALE_VERSION" };
      }
      this.state.version = Math.trunc(incomingVersion);
      response = { version: this.state.version };
    } else if (op.type === "placement.reconcile") {
      // Reconciliation is monotonic: it can only advance a placement epoch.
      const incoming = Array.isArray(op.payload.placements) ? op.payload.placements : [];
      let changed = 0;
      for (const item of incoming) {
        const entry = item as Partial<Placement>;
        if (
          typeof entry.partitionKey !== "string" ||
          typeof entry.writerNodeId !== "string"
        )
          continue;
        const epoch = Number(entry.ownershipEpoch);
        if (!Number.isFinite(epoch) || epoch > this.state.authority.epoch) continue;
        const existing = this.state.placements[entry.partitionKey];
        if (existing && epoch <= existing.ownershipEpoch) continue;
        this.state.placements[entry.partitionKey] = {
          partitionKey: entry.partitionKey,
          writerNodeId: entry.writerNodeId,
          ownershipEpoch: epoch,
          assignedAt: now,
        };
        changed += 1;
      }
      response = { changed, version: this.state.version };
    } else if (op.type === "lease.acquire" || op.type === "lease.release") {
      response = {
        lease: op.type === "lease.acquire" ? String(op.payload.holderId ?? "") : null,
      };
    } else {
      return { status: 400, ok: false, code: "UNKNOWN_OP" };
    }

    this.renewAuthority();
    this.state.version += 1;
    this.state.updatedAt = now;
    this.state.processed[op.opId] = { at: now, response };
    this.pruneProcessed();
    return {
      status: 200,
      ok: true,
      duplicate: false,
      result: response,
      authority: { ...this.state.authority },
      version: this.state.version,
    };
  }

  private failover(op: SignedOperation, now: number): OpResult {
    const target = String(op.payload.toController ?? "");
    const nextEpoch = Number(op.payload.epoch);
    if (!target || !Number.isFinite(nextEpoch)) {
      return { status: 400, ok: false, code: "BAD_FAILOVER" };
    }
    if (target !== this.controllerId) {
      return {
        status: 409,
        ok: false,
        code: "FAILOVER_TARGET_MISMATCH",
        authority: { ...this.state.authority },
      };
    }
    const old = this.state.authority;
    if (nextEpoch <= old.epoch) {
      return { status: 409, ok: false, code: "EPOCH_NOT_ADVANCED" };
    }
    if (now <= old.expiresAt + this.skewMs) {
      return {
        status: 409,
        ok: false,
        code: "OLD_AUTHORITY_LEASE_ACTIVE",
        authority: { ...old },
      };
    }
    if (op.authorityEpoch < old.epoch) {
      return { status: 409, ok: false, code: "STALE_EPOCH" };
    }
    this.state.authority = {
      controllerId: this.controllerId,
      epoch: nextEpoch,
      fenceToken: randomUUID(),
      grantedAt: now,
      expiresAt: now + this.leaseMs,
    };
    this.state.version += 1;
    this.state.updatedAt = now;
    const response = { authority: { ...this.state.authority } };
    this.state.processed[op.opId] = { at: now, response };
    this.pruneProcessed();
    return {
      status: 200,
      ok: true,
      duplicate: false,
      result: response,
      authority: { ...this.state.authority },
      version: this.state.version,
    };
  }

  private pruneProcessed(): void {
    const entries = Object.entries(this.state.processed);
    if (entries.length <= PROCESSED_LIMIT) return;
    entries.sort((a, b) => a[1].at - b[1].at);
    this.state.processed = Object.fromEntries(
      entries.slice(entries.length - PROCESSED_LIMIT),
    );
  }

  /** Read-only snapshot for standbys and clients. */
  readSnapshot(now = this.now()) {
    const leaseActive = now <= this.state.authority.expiresAt + this.skewMs;
    const role: ControllerRole =
      this.state.authority.controllerId === this.controllerId && leaseActive
        ? "authority"
        : "standby";
    return {
      controllerId: this.controllerId,
      role,
      authority: { ...this.state.authority },
      authorityActive: leaseActive,
      version: this.state.version,
      placements: { ...this.state.placements },
      updatedAt: this.state.updatedAt,
    };
  }
}
