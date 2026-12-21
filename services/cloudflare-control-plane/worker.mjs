/**
 * ChatMesh Cloudflare control-plane Worker + Durable Object (Phase 4b Task 6).
 *
 * Contract:
 * - Each Cloudflare account hosts one independent controller DO (`ControlPlane`)
 *   with its own durable state and monotonic authority epoch.
 * - Controllers are NOT treated as one automatically consistent cluster. A
 *   client/auxiliary controller chooses snapshots by a defined protocol:
 *   highest signed (authorityEpoch, version); writes require a signed operation
 *   accepted by the authority controller. Idempotent opIds and monotonic epochs
 *   reject stale/duplicate operations.
 * - Reads: GET /healthz, GET /v1/snapshot (signed, bounded TTL), GET /jwks.json.
 * - Writes: POST /v1/op with a signed operation envelope (HMAC-SHA256 shared
 *   control key): snapshot.update, epoch.advance, registry.update, breaker.set,
 *   quota.reserve, admit, placement.assign, lease.acquire/renew/release,
 *   reconcile.
 *
 * Secrets/vars: CONTROL_SIGNING_KEY (secret), ACCOUNT_LABEL, WORKER_NAME,
 * JWKS_JSON (public key set only; no private key material).
 */
import { DurableObject } from "cloudflare:workers";

const SNAPSHOT_TTL_MS = 30_000;
const OP_MAX_SKEW_MS = 120_000;
const LEASE_MAX_TTL_SECONDS = 300;
const PROCESSED_LIMIT = 500;
const PAYLOAD_KEYS = [
  "registry",
  "providers",
  "quotaReservations",
  "placements",
  "circuitBreakers",
  "config",
];

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return toHex(signature);
}

function safeEqual(a, b) {
  const left = String(a);
  const right = String(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

function defaultState() {
  return {
    authorityEpoch: 1,
    version: 0,
    payload: {
      registry: {},
      providers: {},
      quotaReservations: {},
      placements: {},
      circuitBreakers: {},
      config: {},
    },
    lease: null,
    processed: {},
    updatedAt: new Date().toISOString(),
  };
}

export class ControlPlane extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  async loadState() {
    let state = await this.ctx.storage.get("state");
    if (!state || typeof state !== "object") {
      state = defaultState();
      await this.ctx.storage.put("state", state);
    }
    if (!state.processed) state.processed = {};
    return state;
  }

  async saveState(state) {
    const entries = Object.entries(state.processed ?? {});
    if (entries.length > PROCESSED_LIMIT) {
      entries.sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0));
      state.processed = Object.fromEntries(entries.slice(entries.length - PROCESSED_LIMIT));
    }
    state.updatedAt = new Date().toISOString();
    await this.ctx.storage.put("state", state);
  }

  async signedSnapshot(state) {
    const now = Date.now();
    const unsigned = {
      account: this.env.ACCOUNT_LABEL ?? "unknown",
      controller: this.env.WORKER_NAME ?? "chatmesh-control",
      authorityEpoch: state.authorityEpoch,
      version: state.version,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SNAPSHOT_TTL_MS).toISOString(),
      payload: state.payload,
      lease: state.lease && state.lease.expiresAt > now ? state.lease : null,
      updatedAt: state.updatedAt,
    };
    const signature = await hmacHex(
      this.env.CONTROL_SIGNING_KEY ?? "",
      stableStringify(unsigned),
    );
    return { ...unsigned, signature };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const state = await this.loadState();
    const now = Date.now();

    if (request.method === "GET" && url.pathname === "/healthz") {
      return json({
        ok: true,
        service: "chatmesh-control-plane",
        account: this.env.ACCOUNT_LABEL ?? "unknown",
        controller: this.env.WORKER_NAME ?? "chatmesh-control",
        authorityEpoch: state.authorityEpoch,
        version: state.version,
        leaseActive: Boolean(state.lease && state.lease.expiresAt > now),
        updatedAt: state.updatedAt,
      });
    }

    if (request.method === "GET" && url.pathname === "/v1/snapshot") {
      return json(await this.signedSnapshot(state));
    }

    if (request.method === "POST" && url.pathname === "/v1/op") {
      let envelope;
      try {
        envelope = await request.json();
      } catch {
        return json({ ok: false, code: "BAD_JSON" }, 400);
      }
      const { opId, type, issuedAt, payload, signature } = envelope ?? {};
      const authorityEpoch = Number(envelope?.authorityEpoch);
      if (
        typeof opId !== "string" ||
        opId.length < 8 ||
        opId.length > 120 ||
        typeof type !== "string" ||
        typeof issuedAt !== "number" ||
        !Number.isFinite(authorityEpoch) ||
        typeof signature !== "string" ||
        !this.env.CONTROL_SIGNING_KEY
      ) {
        return json({ ok: false, code: "BAD_ENVELOPE" }, 400);
      }
      if (Math.abs(now - issuedAt) > OP_MAX_SKEW_MS) {
        return json({ ok: false, code: "OP_EXPIRED" }, 401);
      }
      const signedData = stableStringify({ opId, type, authorityEpoch, issuedAt, payload });
      const expected = await hmacHex(this.env.CONTROL_SIGNING_KEY, signedData);
      if (!safeEqual(signature, expected)) {
        return json({ ok: false, code: "BAD_SIGNATURE" }, 401);
      }
      const replay = state.processed[opId];
      if (replay) {
        return json({ ok: true, duplicate: true, result: replay.response, state: this.publicState(state, now) });
      }
      const fail = async (code, status = 409, extra = {}) => {
        // Rejections are not recorded as processed ops, so a corrected retry
        // or reconciliation can proceed; idempotency applies to accepted ops.
        return json({ ok: false, code, ...extra, state: this.publicState(state, now) }, status);
      };
      if (authorityEpoch < state.authorityEpoch) {
        return fail("STALE_EPOCH");
      }

      let response;
      let replicatedVersion = 0;
      if (type === "snapshot.update") {
        // Replicated authoritative snapshot replaces the payload maps exactly
        // (absent entries are removed) so standbys converge byte-for-byte.
        const replaced = {};
        for (const key of PAYLOAD_KEYS) {
          const value = payload?.[key];
          replaced[key] = value && typeof value === "object" ? value : key === "config" ? {} : {};
        }
        state.payload = replaced;
        if (authorityEpoch > state.authorityEpoch) state.authorityEpoch = authorityEpoch;
        const rv = Number(payload?.replicatedVersion);
        if (Number.isFinite(rv) && rv > 0) replicatedVersion = Math.trunc(rv);
        response = { applied: true, authorityEpoch: state.authorityEpoch };
      } else if (type === "epoch.advance") {
        const nextEpoch = Number(payload?.authorityEpoch ?? authorityEpoch);
        if (!Number.isFinite(nextEpoch) || nextEpoch <= state.authorityEpoch) {
          return fail("EPOCH_NOT_ADVANCED");
        }
        state.authorityEpoch = nextEpoch;
        response = { authorityEpoch: state.authorityEpoch };
      } else if (type === "registry.update") {
        const nodeId = payload?.nodeId;
        if (typeof nodeId !== "string" || !nodeId) return fail("BAD_REGISTRY_UPDATE", 400);
        const existing = state.payload.registry[nodeId] ?? {};
        state.payload.registry[nodeId] = {
          ...existing,
          ...(payload.patch ?? {}),
          updatedAt: new Date(now).toISOString(),
        };
        response = { nodeId, registry: state.payload.registry[nodeId] };
      } else if (type === "breaker.set") {
        const providerId = payload?.providerId;
        const breakerState = payload?.state;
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
        const providerId = payload?.providerId;
        const amount = Number(payload?.amount ?? 0);
        if (typeof providerId !== "string" || !Number.isFinite(amount) || amount < 0) {
          return fail("BAD_RESERVATION", 400);
        }
        const current = state.payload.quotaReservations[providerId] ?? {
          limit: Number(payload?.limit ?? 0),
          reserved: 0,
          reservations: {},
        };
        const limit = Number.isFinite(Number(payload?.limit))
          ? Number(payload.limit)
          : Number(current.limit ?? 0);
        if (current.reserved + amount > limit) {
          return fail("INSUFFICIENT_BUDGET", 409, { reserved: current.reserved, limit });
        }
        const reservationId = typeof payload?.reservationId === "string" ? payload.reservationId : opId;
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
        const providerId = payload?.providerId;
        if (typeof providerId !== "string") return fail("BAD_ADMISSION", 400);
        const breaker = state.payload.circuitBreakers[providerId];
        if (breaker?.state === "open") {
          return fail("CIRCUIT_OPEN", 200, { admitted: false });
        }
        const quota = state.payload.quotaReservations[providerId];
        const requested = Number(payload?.amount ?? 1);
        if (quota && quota.reserved + requested > quota.limit) {
          return fail("QUOTA_EXHAUSTED", 200, { admitted: false, reserved: quota.reserved, limit: quota.limit });
        }
        response = {
          admitted: true,
          providerId,
          reserved: quota?.reserved ?? 0,
          limit: quota?.limit ?? null,
        };
      } else if (type === "placement.assign") {
        const partitionKey = payload?.partitionKey;
        const writerNodeId = payload?.writerNodeId;
        const ownershipEpoch = Number(payload?.ownershipEpoch);
        if (typeof partitionKey !== "string" || typeof writerNodeId !== "string" || !Number.isFinite(ownershipEpoch)) {
          return fail("BAD_PLACEMENT", 400);
        }
        const existing = state.payload.placements[partitionKey];
        if (existing && ownershipEpoch <= Number(existing.ownershipEpoch ?? 0)) {
          return fail("STALE_OWNERSHIP", 409, { existing });
        }
        if (ownershipEpoch > state.authorityEpoch) {
          return fail("EPOCH_AHEAD_OF_AUTHORITY", 409);
        }
        state.payload.placements[partitionKey] = {
          partitionKey,
          writerNodeId,
          ownershipEpoch,
          assignedAt: new Date(now).toISOString(),
        };
        response = { placement: state.payload.placements[partitionKey] };
      } else if (type === "lease.acquire") {
        const holderId = payload?.holderId;
        const ttlSeconds = Math.max(5, Math.min(LEASE_MAX_TTL_SECONDS, Number(payload?.ttlSeconds ?? 60)));
        if (typeof holderId !== "string" || !holderId) return fail("BAD_LEASE", 400);
        if (state.lease && state.lease.expiresAt > now && state.lease.holderId !== holderId) {
          return fail("LEASE_HELD", 409, { lease: state.lease });
        }
        state.lease = {
          holderId,
          authorityEpoch: state.authorityEpoch,
          acquiredAt: new Date(now).toISOString(),
          expiresAt: now + ttlSeconds * 1000,
        };
        response = { lease: state.lease };
      } else if (type === "lease.renew") {
        const holderId = payload?.holderId;
        const ttlSeconds = Math.max(5, Math.min(LEASE_MAX_TTL_SECONDS, Number(payload?.ttlSeconds ?? 60)));
        if (!state.lease || state.lease.holderId !== holderId || state.lease.expiresAt <= now) {
          return fail("LEASE_NOT_HELD", 409);
        }
        state.lease = {
          ...state.lease,
          authorityEpoch: state.authorityEpoch,
          expiresAt: now + ttlSeconds * 1000,
          renewedAt: new Date(now).toISOString(),
        };
        response = { lease: state.lease };
      } else if (type === "lease.release") {
        const holderId = payload?.holderId;
        if (!state.lease || state.lease.holderId !== holderId) return fail("LEASE_NOT_HELD", 409);
        state.lease = null;
        response = { released: true };
      } else if (type === "reconcile") {
        response = { snapshot: await this.signedSnapshot(state) };
      } else {
        return fail("UNKNOWN_OP", 400);
      }

      state.version = Math.max(state.version + 1, replicatedVersion);
      state.processed[opId] = { at: now, type, response };
      await this.saveState(state);
      return json({
        ok: true,
        duplicate: false,
        result: response,
        state: this.publicState(state, now),
        snapshot: await this.signedSnapshot(state),
      });
    }

    return json({ ok: false, code: "NOT_FOUND" }, 404);
  }

  publicState(state, now) {
    return {
      authorityEpoch: state.authorityEpoch,
      version: state.version,
      lease: state.lease && state.lease.expiresAt > now ? state.lease : null,
      updatedAt: state.updatedAt,
    };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/jwks.json") {
      if (!env.JWKS_JSON) return json({ keys: [] }, 404);
      try {
        return json(JSON.parse(env.JWKS_JSON), 200, {
          "cache-control": "public, max-age=300",
        });
      } catch {
        return json({ keys: [] }, 500);
      }
    }
    const stub = env.CONTROL.get(env.CONTROL.idFromName("global"));
    return stub.fetch(request);
  },
};
