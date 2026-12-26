import { createHash, createHmac, randomUUID } from "node:crypto";

/**
 * ChatMesh control-plane protocol + laptop auxiliary controller (Task 6).
 *
 * Consistency protocol ("highest signed authority epoch"):
 * - Every Cloudflare account controller (DO) is independent. Controllers are
 *   never assumed to form an automatically consistent cluster.
 * - Every snapshot is HMAC-signed and carries (authorityEpoch, version,
 *   issuedAt, expiresAt, payload). Clients accept only correctly signed
 *   snapshots and select the highest authorityEpoch, then highest version.
 * - Within the highest epoch the highest version is authoritative; a lagging
 *   lower version is caught up by reconciliation. If two controllers report
 *   the same epoch AND version with different payload hashes, the result is
 *   marked `conflict` and ownership changes are refused (fail-closed).
 * - Every mutating operation carries opId, authorityEpoch, issuedAt and an
 *   HMAC signature. Controllers reject stale epochs and dedupe opIds.
 * - While controllers are unavailable, a cached valid snapshot + bounded
 *   configuration lease permits read admissions; ownership changes are never
 *   made from an expired/stale snapshot. Currently valid assignments stay.
 */

export type ControllerEndpoint = { label: string; url: string; provider?: string };

export type ControlSnapshot = {
  account: string;
  controller: string;
  authorityEpoch: number;
  version: number;
  issuedAt: string;
  expiresAt: string;
  payload: {
    registry: Record<string, unknown>;
    providers: Record<string, unknown>;
    quotaReservations: Record<string, { limit: number; reserved: number }>;
    placements: Record<string, { writerNodeId: string; ownershipEpoch: number }>;
    circuitBreakers: Record<string, { state: string; reason?: string | null }>;
    config: Record<string, unknown>;
  };
  lease: { holderId: string; expiresAt: number; authorityEpoch?: number } | null;
  authority?: {
    controllerId: string | null;
    epoch: number;
    expiresAt: number;
    fenceToken?: string;
  } | null;
  updatedAt: string;
  signature: string;
};

export type SignedOperation = {
  opId: string;
  type: string;
  authorityEpoch: number;
  issuedAt: number;
  payload: Record<string, unknown>;
  signature: string;
};

export type OperationResult = {
  ok: boolean;
  duplicate?: boolean;
  code?: string;
  result?: Record<string, unknown>;
  snapshot?: ControlSnapshot;
  [key: string]: unknown;
};

export type RoutingManifest = {
  schemaVersion: number;
  manifestVersion: number;
  issuer: string;
  issuedAt: string;
  controllers: ControllerEndpoint[];
  policy: {
    maxAttemptsPerEndpoint: number;
    maxTotalAttempts: number;
    requestTimeoutMs: number;
    failureThreshold: number;
    cooldownMs: number;
    staleRejectMs: number;
  };
  signature: string;
};

export function verifyRoutingManifest(
  secret: string,
  manifest: RoutingManifest,
): boolean {
  if (!manifest || typeof manifest.signature !== "string") return false;
  const { signature, ...unsigned } = manifest;
  return safeEqualHex(signature, signPayload(secret, stableStringify(unsigned)));
}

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

export function signPayload(secret: string, data: string): string {
  return createHmac("sha256", secret).update(data).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function verifySnapshotSignature(
  secret: string,
  snapshot: ControlSnapshot,
): boolean {
  if (!snapshot || typeof snapshot.signature !== "string") return false;
  const { signature, ...unsigned } = snapshot;
  const expected = signPayload(secret, stableStringify(unsigned));
  return safeEqualHex(signature, expected);
}

export function payloadHash(snapshot: ControlSnapshot): string {
  return createHash("sha256").update(stableStringify(snapshot.payload)).digest("hex");
}

export function signControlOperation(
  secret: string,
  input: {
    opId?: string;
    type: string;
    authorityEpoch: number;
    issuedAt?: number;
    payload?: Record<string, unknown>;
  },
): SignedOperation {
  const opId = input.opId ?? `op_${randomUUID()}`;
  const issuedAt = input.issuedAt ?? Date.now();
  const payload = input.payload ?? {};
  const authorityEpoch = input.authorityEpoch;
  const data = stableStringify({
    opId,
    type: input.type,
    authorityEpoch,
    issuedAt,
    payload,
  });
  return {
    opId,
    type: input.type,
    authorityEpoch,
    issuedAt,
    payload,
    signature: signPayload(secret, data),
  };
}

export type AuthoritySelection = {
  snapshot: ControlSnapshot | null;
  conflict: boolean;
  reason: string;
  candidates: number;
};

/**
 * Defined selection protocol: highest authorityEpoch, then highest version.
 * Conflicts at the highest epoch are surfaced, never silently merged.
 */
export function selectAuthoritativeSnapshot(
  snapshots: ControlSnapshot[],
  now = Date.now(),
): AuthoritySelection {
  const valid = snapshots.filter(
    (item) =>
      item &&
      Number.isFinite(item.authorityEpoch) &&
      Number.isFinite(item.version) &&
      Date.parse(item.expiresAt) > now - 5 * 60_000,
  );
  if (valid.length === 0) {
    return {
      snapshot: null,
      conflict: false,
      reason: "no_valid_snapshots",
      candidates: 0,
    };
  }
  const holdsAuthority = (item: ControlSnapshot) =>
    Boolean(item.authority?.controllerId) &&
    (item.authority?.controllerId === item.controller ||
      item.authority?.controllerId === item.account);
  const leaseActive = (item: ControlSnapshot) =>
    Number(item.authority?.expiresAt ?? 0) > now;
  // A converged standby has the same epoch/version/payload but no local
  // authority. Prefer the controller that actually holds the durable authority
  // so ownership operations are not misrouted to a standby.
  const sorted = [...valid].sort(
    (a, b) =>
      b.authorityEpoch - a.authorityEpoch ||
      b.version - a.version ||
      Number(leaseActive(b)) - Number(leaseActive(a)) ||
      Number(holdsAuthority(b)) - Number(holdsAuthority(a)) ||
      a.account.localeCompare(b.account),
  );
  const top = sorted[0]!;
  const sameEpoch = valid.filter((item) => item.authorityEpoch === top.authorityEpoch);
  const conflicting = sameEpoch.filter(
    (item) => item.version === top.version && payloadHash(item) !== payloadHash(top),
  );
  return {
    snapshot: top,
    conflict: conflicting.length > 0,
    reason: conflicting.length > 0 ? "same_epoch_conflict" : "highest_epoch_version",
    candidates: valid.length,
  };
}

type CacheEntry = {
  snapshot: ControlSnapshot;
  selectedAt: number;
  validUntil: number;
  conflict: boolean;
};

type CircuitState = { failures: number; openUntil: number; openedAt: number | null };

export class AuxiliaryController {
  private endpoints: ControllerEndpoint[];
  private readonly secret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly holderId: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly maxAttemptsPerEndpoint: number;
  private readonly maxTotalAttempts: number;
  private readonly retryBaseMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly circuits = new Map<string, CircuitState>();
  private manifestVersion = 0;
  private cache: CacheEntry | null = null;

  constructor(options: {
    endpoints: ControllerEndpoint[];
    signingKey: string;
    holderId?: string;
    fetchImpl?: typeof fetch;
    now?: () => number;
    failureThreshold?: number;
    cooldownMs?: number;
    maxAttemptsPerEndpoint?: number;
    maxTotalAttempts?: number;
    retryBaseMs?: number;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
  }) {
    this.endpoints = [...options.endpoints];
    this.secret = options.signingKey;
    this.holderId = options.holderId ?? `laptop-aux-${randomUUID()}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.failureThreshold = Math.min(10, Math.max(1, options.failureThreshold ?? 3));
    this.cooldownMs = Math.min(120_000, Math.max(100, options.cooldownMs ?? 15_000));
    this.maxAttemptsPerEndpoint = Math.min(
      3,
      Math.max(1, options.maxAttemptsPerEndpoint ?? 1),
    );
    this.maxTotalAttempts = Math.min(8, Math.max(1, options.maxTotalAttempts ?? 4));
    this.retryBaseMs = Math.min(5_000, Math.max(1, options.retryBaseMs ?? 200));
    this.sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
  }

  endpointsSnapshot(): ControllerEndpoint[] {
    return this.endpoints.map((item) => ({ ...item }));
  }

  circuitSnapshot(): Record<
    string,
    { failures: number; open: boolean; openUntil: number }
  > {
    const out: Record<string, { failures: number; open: boolean; openUntil: number }> =
      {};
    const now = this.now();
    for (const endpoint of this.endpoints) {
      const circuit = this.circuits.get(endpoint.label);
      out[endpoint.label] = {
        failures: circuit?.failures ?? 0,
        open: Boolean(circuit && circuit.openUntil > now),
        openUntil: circuit && circuit.openUntil > now ? circuit.openUntil : 0,
      };
    }
    return out;
  }

  private circuitAvailable(label: string, now = this.now()): boolean {
    const circuit = this.circuits.get(label);
    if (!circuit) return true;
    if (circuit.openUntil > now) return false;
    // Cooldown elapsed: allow one bounded probe (half-open).
    return true;
  }

  private recordSuccess(label: string): void {
    this.circuits.set(label, { failures: 0, openUntil: 0, openedAt: null });
  }

  private recordFailure(label: string, now = this.now()): void {
    const current = this.circuits.get(label) ?? {
      failures: 0,
      openUntil: 0,
      openedAt: null,
    };
    const failures = current.failures + 1;
    if (failures >= this.failureThreshold) {
      this.circuits.set(label, {
        failures,
        openUntil: now + this.cooldownMs,
        openedAt: current.openedAt ?? now,
      });
    } else {
      this.circuits.set(label, { failures, openUntil: 0, openedAt: current.openedAt });
    }
  }

  private backoffMs(attempt: number): number {
    const base = Math.min(2_000, this.retryBaseMs * 2 ** Math.max(0, attempt - 1));
    // Jitter in [0.5, 1.0] keeps retries bounded and avoids synchronized storms.
    return Math.max(1, Math.round(base * (0.5 + this.random() * 0.5)));
  }

  async fetchSnapshot(endpoint: ControllerEndpoint): Promise<ControlSnapshot> {
    const res = await this.fetchImpl(`${endpoint.url}/v1/snapshot`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`snapshot_http_${res.status}`);
    const snapshot = (await res.json()) as ControlSnapshot;
    if (!verifySnapshotSignature(this.secret, snapshot)) {
      throw new Error("snapshot_bad_signature");
    }
    return snapshot;
  }

  async collectSnapshots(): Promise<{
    snapshots: ControlSnapshot[];
    unavailable: string[];
  }> {
    const now = this.now();
    const results = await Promise.allSettled(
      this.endpoints.map(async (endpoint) => {
        if (!this.circuitAvailable(endpoint.label, now)) {
          throw new Error("circuit_open");
        }
        try {
          const snapshot = await this.fetchSnapshot(endpoint);
          this.recordSuccess(endpoint.label);
          return { label: endpoint.label, snapshot };
        } catch (error) {
          this.recordFailure(endpoint.label, now);
          throw error;
        }
      }),
    );
    const snapshots: ControlSnapshot[] = [];
    const unavailable: string[] = [];
    results.forEach((result, index) => {
      if (result.status === "fulfilled") snapshots.push(result.value.snapshot);
      else unavailable.push(this.endpoints[index]!.label);
    });
    return { snapshots, unavailable };
  }

  /**
   * Fetches and verifies the signed cloud routing manifest from any reachable
   * controller. When the primary is completely unreachable, a secondary
   * endpoint in the configured list serves the manifest and refreshes the
   * ordered controller list. Older manifest versions are rejected as stale.
   */
  async refreshEndpoints(preferredLabel?: string): Promise<{
    ok: boolean;
    manifestVersion: number | null;
    source: string | null;
    controllers: ControllerEndpoint[];
    unavailable: string[];
    reason?: string;
  }> {
    const now = this.now();
    const preferred = preferredLabel
      ? this.endpoints.filter((item) => item.label === preferredLabel)
      : [];
    const ordered = [
      ...preferred,
      ...this.endpoints.filter((item) => item.label !== preferredLabel),
    ];
    const unavailable: string[] = [];
    for (const endpoint of ordered) {
      if (!this.circuitAvailable(endpoint.label, now)) {
        unavailable.push(endpoint.label);
        continue;
      }
      try {
        const res = await this.fetchImpl(`${endpoint.url}/v1/routing`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          unavailable.push(endpoint.label);
          continue;
        }
        const manifest = (await res.json()) as RoutingManifest;
        if (!verifyRoutingManifest(this.secret, manifest)) {
          unavailable.push(endpoint.label);
          continue;
        }
        if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.controllers)) {
          unavailable.push(endpoint.label);
          continue;
        }
        const issuedAt = Date.parse(manifest.issuedAt);
        const staleMs = Math.max(5_000, Number(manifest.policy?.staleRejectMs ?? 30_000));
        if (!Number.isFinite(manifest.manifestVersion) || !Number.isFinite(issuedAt)) {
          unavailable.push(endpoint.label);
          continue;
        }
        if (now - issuedAt > staleMs || issuedAt - now > 5_000) {
          unavailable.push(endpoint.label);
          continue;
        }
        if (manifest.manifestVersion < this.manifestVersion) {
          unavailable.push(endpoint.label);
          continue;
        }
        const controllers = manifest.controllers
          .filter(
            (item) =>
              item &&
              typeof item.label === "string" &&
              item.label.length <= 16 &&
              typeof item.url === "string" &&
              /^https:\/\/[^\s]+$/.test(item.url),
          )
          .slice(0, 5)
          .map((item) => ({
            label: item.label,
            url: item.url.replace(/\/$/, ""),
            provider: item.provider ?? "cloudflare",
          }));
        if (controllers.length === 0) {
          unavailable.push(endpoint.label);
          continue;
        }
        const changed =
          controllers.length !== this.endpoints.length ||
          controllers.some(
            (item, index) =>
              item.label !== this.endpoints[index]?.label ||
              item.url !== this.endpoints[index]?.url,
          );
        if (changed) this.endpoints = controllers;
        this.manifestVersion = manifest.manifestVersion;
        this.recordSuccess(endpoint.label);
        return {
          ok: true,
          manifestVersion: manifest.manifestVersion,
          source: endpoint.label,
          controllers: this.endpointsSnapshot(),
          unavailable,
        };
      } catch {
        this.recordFailure(endpoint.label, now);
        unavailable.push(endpoint.label);
      }
    }
    return {
      ok: false,
      manifestVersion: null,
      source: null,
      controllers: this.endpointsSnapshot(),
      unavailable,
      reason: "routing_manifest_unavailable",
    };
  }

  /**
   * Selects the authoritative snapshot. When all controllers are unreachable
   * it falls back to the cached snapshot only while its bounded validity
   * window remains; otherwise it fails closed.
   */
  async authoritative(options: { allowStale?: boolean } = {}): Promise<{
    snapshot: ControlSnapshot;
    conflict: boolean;
    degraded: boolean;
    unavailable: string[];
    reason: string;
  }> {
    const { snapshots, unavailable } = await this.collectSnapshots();
    const selection = selectAuthoritativeSnapshot(snapshots, this.now());
    if (selection.snapshot) {
      this.cache = {
        snapshot: selection.snapshot,
        selectedAt: this.now(),
        validUntil: Date.parse(selection.snapshot.expiresAt),
        conflict: selection.conflict,
      };
      return {
        snapshot: selection.snapshot,
        conflict: selection.conflict,
        degraded: unavailable.length > 0,
        unavailable,
        reason: selection.reason,
      };
    }
    if (this.cache) {
      const cacheValid = this.now() <= this.cache.validUntil;
      if (cacheValid || options.allowStale) {
        return {
          snapshot: this.cache.snapshot,
          conflict: this.cache.conflict,
          degraded: true,
          unavailable,
          reason: cacheValid ? "cached_snapshot_valid" : "cached_snapshot_stale",
        };
      }
    }
    throw new Error("control_plane_unavailable_no_valid_lease");
  }

  async signedOperation(
    endpoint: ControllerEndpoint,
    op: SignedOperation,
  ): Promise<OperationResult> {
    const res = await this.fetchImpl(`${endpoint.url}/v1/op`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(op),
      signal: AbortSignal.timeout(8000),
    });
    const body = (await res
      .json()
      .catch(() => ({ ok: false, code: "BAD_RESPONSE" }))) as OperationResult;
    return { ...body, httpStatus: res.status };
  }

  /**
   * Executes one signed, idempotent operation with bounded retries and
   * endpoint failover. Retries reuse the same opId so a duplicate delivery is
   * deduplicated by controllers. Transport failures and 408/429/5xx are
   * retryable; application-level rejections (409 stale epoch/ownership, 401
   * bad signature) are returned immediately to prevent failover loops.
   */
  async signedOperationResilient(
    op: SignedOperation,
    preferredLabel?: string,
  ): Promise<OperationResult> {
    const preferred = preferredLabel
      ? this.endpoints.filter((item) => item.label === preferredLabel)
      : [];
    const ordered = [
      ...preferred,
      ...this.endpoints.filter((item) => item.label !== preferredLabel),
    ];
    const attempts: { label: string; code: string; status?: number }[] = [];
    let totalAttempts = 0;
    for (const endpoint of ordered) {
      if (totalAttempts >= this.maxTotalAttempts) break;
      if (!this.circuitAvailable(endpoint.label, this.now())) {
        attempts.push({ label: endpoint.label, code: "CIRCUIT_OPEN" });
        continue;
      }
      for (let attempt = 1; attempt <= this.maxAttemptsPerEndpoint; attempt += 1) {
        if (totalAttempts >= this.maxTotalAttempts) break;
        totalAttempts += 1;
        try {
          const res = await this.fetchImpl(`${endpoint.url}/v1/op`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(op),
            signal: AbortSignal.timeout(8000),
          });
          const body = (await res
            .json()
            .catch(() => ({ ok: false, code: "BAD_RESPONSE" }))) as OperationResult;
          const transient = res.status >= 500 || res.status === 408 || res.status === 429;
          if (transient) {
            this.recordFailure(endpoint.label);
            attempts.push({
              label: endpoint.label,
              code: String(body.code ?? `HTTP_${res.status}`),
              status: res.status,
            });
            if (attempt < this.maxAttemptsPerEndpoint)
              await this.sleep(this.backoffMs(attempt));
            continue;
          }
          // Reached the controller and received a protocol-level decision.
          this.recordSuccess(endpoint.label);
          return {
            ...body,
            httpStatus: res.status,
            endpointLabel: endpoint.label,
            failoverAttempts: totalAttempts,
            attemptLog: attempts,
          };
        } catch (error) {
          this.recordFailure(endpoint.label);
          attempts.push({
            label: endpoint.label,
            code: error instanceof Error ? error.message.slice(0, 60) : "fetch_failed",
          });
          if (attempt < this.maxAttemptsPerEndpoint)
            await this.sleep(this.backoffMs(attempt));
        }
      }
    }
    return {
      ok: false,
      code: "CONTROL_PLANE_UNAVAILABLE",
      endpointLabel: null,
      failoverAttempts: totalAttempts,
      attemptLog: attempts,
    };
  }

  async operate(
    endpointLabel: string,
    input: {
      type: string;
      payload?: Record<string, unknown>;
      authorityEpoch?: number;
      opId?: string;
    },
  ): Promise<OperationResult> {
    const endpoint = this.endpoints.find((item) => item.label === endpointLabel);
    if (!endpoint) throw new Error(`unknown_controller:${endpointLabel}`);
    const authority = await this.authoritative();
    const op = signControlOperation(this.secret, {
      opId: input.opId,
      type: input.type,
      authorityEpoch: input.authorityEpoch ?? authority.snapshot.authorityEpoch,
      payload: input.payload,
    });
    return this.signedOperationResilient(op, endpoint.label);
  }

  async acquireLease(endpointLabel: string, ttlSeconds = 60): Promise<OperationResult> {
    const authority = await this.authoritative();
    return this.operate(endpointLabel, {
      type: "lease.acquire",
      authorityEpoch: authority.snapshot.authorityEpoch,
      payload: { holderId: this.holderId, ttlSeconds },
    });
  }

  /**
   * Quota/circuit-breaker admission using the selected snapshot. When the
   * snapshot has expired the bounded configuration lease is over and new
   * admissions fail closed; existing valid assignments remain untouched.
   */
  admissionDecision(
    providerId: string,
    amount = 1,
  ):
    | { admitted: true; source: "live" | "cache" }
    | { admitted: false; code: string; source: "live" | "cache" } {
    const entry = this.cache;
    if (!entry) return { admitted: false, code: "NO_CONTROL_SNAPSHOT", source: "cache" };
    const live = this.now() <= entry.validUntil;
    if (!live)
      return { admitted: false, code: "STALE_CONTROL_SNAPSHOT", source: "cache" };
    // Independent controllers that disagree at the same epoch are split-brain:
    // never make new admissions from a conflicted composition.
    if (entry.conflict) {
      return { admitted: false, code: "CONTROL_SNAPSHOT_CONFLICT", source: "live" };
    }
    const breaker = entry.snapshot.payload.circuitBreakers?.[providerId];
    if (breaker?.state === "open") {
      return { admitted: false, code: "CIRCUIT_OPEN", source: live ? "live" : "cache" };
    }
    const quota = entry.snapshot.payload.quotaReservations?.[providerId];
    if (quota && quota.reserved + amount > quota.limit) {
      return { admitted: false, code: "QUOTA_EXHAUSTED", source: "live" };
    }
    return { admitted: true, source: "live" };
  }

  /**
   * Ownership changes require a fresh, non-conflicting authoritative snapshot
   * and a strictly higher ownership epoch. Refuses when control is degraded.
   */
  async assignPlacement(
    partitionKey: string,
    writerNodeId: string,
    ownershipEpoch: number,
  ): Promise<OperationResult> {
    const authority = await this.authoritative();
    if (authority.degraded) {
      return { ok: false, code: "DEGRADED_CONTROL_PLANE_OWNERSHIP_REFUSED" };
    }
    if (authority.conflict) {
      return { ok: false, code: "CONTROL_SNAPSHOT_CONFLICT_OWNERSHIP_REFUSED" };
    }
    // A live controller can only return a fresh signed snapshot; if every
    // controller returned an expired snapshot (replay/stale response), do not
    // grant new write ownership from it even inside the read-grace window.
    if (this.now() >= Date.parse(authority.snapshot.expiresAt)) {
      return { ok: false, code: "EXPIRED_CONTROL_SNAPSHOT_OWNERSHIP_REFUSED" };
    }
    const existing = authority.snapshot.payload.placements?.[partitionKey];
    if (existing && ownershipEpoch <= Number(existing.ownershipEpoch ?? 0)) {
      return { ok: false, code: "STALE_OWNERSHIP" };
    }
    const preferred =
      authority.snapshot.account ??
      authority.snapshot.authority?.controllerId ??
      this.endpoints[0]!.label;
    const preferredLabel = this.endpoints.some((item) => item.label === preferred)
      ? preferred
      : this.endpoints[0]!.label;
    return this.signedOperationResilient(
      signControlOperation(this.secret, {
        type: "placement.assign",
        authorityEpoch: authority.snapshot.authorityEpoch,
        payload: { partitionKey, writerNodeId, ownershipEpoch },
      }),
      preferredLabel,
    );
  }

  /**
   * Reconciliation after a controller returns: pushes the authoritative
   * epoch/payload to reachable controllers that are behind. Unreachable
   * controllers are left unmodified and retried on the next reconciliation.
   */
  async reconcile(): Promise<{
    authorityEpoch: number;
    source: string;
    updated: string[];
    alreadyCurrent: string[];
    unavailable: string[];
    refused?: string;
    failed?: { label: string; code?: string }[];
  }> {
    const authority = await this.authoritative();
    if (authority.conflict) {
      return {
        authorityEpoch: authority.snapshot.authorityEpoch,
        source: authority.snapshot.account,
        updated: [],
        alreadyCurrent: [],
        unavailable: authority.unavailable,
        refused: "same_epoch_conflict",
        failed: [],
      };
    }
    const { snapshots, unavailable } = await this.collectSnapshots();
    const byAccount = new Map(snapshots.map((item) => [item.account, item]));
    const updated: string[] = [];
    const alreadyCurrent: string[] = [];
    const failed: { label: string; code?: string }[] = [];
    for (const endpoint of this.endpoints) {
      const label = endpoint.label.toUpperCase();
      const current = byAccount.get(label);
      if (!current) continue;
      if (
        current.authorityEpoch > authority.snapshot.authorityEpoch ||
        (current.authorityEpoch === authority.snapshot.authorityEpoch &&
          current.version >= authority.snapshot.version)
      ) {
        alreadyCurrent.push(label);
        continue;
      }
      const op = signControlOperation(this.secret, {
        type: "snapshot.update",
        authorityEpoch: authority.snapshot.authorityEpoch,
        // Replicate the exact authoritative payload and version so standby
        // snapshots converge without a same-epoch version/payload conflict.
        payload: {
          ...authority.snapshot.payload,
          replicatedVersion: authority.snapshot.version,
        },
      });
      const result = await this.signedOperation(endpoint, op);
      if (result.ok) updated.push(label);
      else failed.push({ label, code: String(result.code ?? "update_failed") });
    }
    return {
      authorityEpoch: authority.snapshot.authorityEpoch,
      source: authority.snapshot.account,
      updated,
      alreadyCurrent,
      unavailable,
      failed,
    };
  }

  getHolderId(): string {
    return this.holderId;
  }
}

export function controllerEndpointsFromEnv(
  env: Record<string, string | undefined> = process.env,
): ControllerEndpoint[] {
  const endpoints: ControllerEndpoint[] = [];
  for (const label of ["A", "B", "C"]) {
    const url = env[`CHATMESH_CONTROL_URL_${label}`];
    if (url) endpoints.push({ label, url: url.replace(/\/$/, "") });
  }
  return endpoints;
}
