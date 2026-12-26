/**
 * ChatMesh Cloudflare control-plane Worker + Durable Object (B85).
 *
 * B85 protocol: single durable mutation authority with safely fenced recovery.
 * - One Durable Object instance holds the authoritative state.
 * - Controllers never renew leases locally. Renewal/grant is a signed POST
 *   /v1/op (`lease.renew` / `lease.grant`) transacted in DO storage; a
 *   controller separated from the DO fails closed.
 * - Failover (`authority.failover`) is target-bound, requires a strictly
 *   higher epoch, and normally requires the durable old lease to have expired
 *   plus bounded clock skew. Explicit operator-signed `forceFence` bumps the
 *   epoch in the same transaction; old authorities are rejected immediately.
 * - Idempotent opIds, stale epoch/token checks and monotonic placement
 *   ownership are enforced by `authority-core.mjs`.
 *
 * Secrets/vars: CONTROL_SIGNING_KEY (secret), ACCOUNT_LABEL, WORKER_NAME,
 * CONTROLLER_ID (optional override of controller id), AUTHORITY_* timing
 * overrides, JWKS_JSON. Bind DO as CONTROL (see wrangler.toml).
 */
import { DurableObject } from "cloudflare:workers";
import {
  DEFAULTS,
  applyOperation,
  normalizeState,
  snapshotBody,
  stableStringify,
} from "./authority-core.mjs";

const PROCESSED_LIMIT = DEFAULTS.processedLimit;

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
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

export class ControlPlane extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  controllerId() {
    return this.env.CONTROLLER_ID ?? this.env.WORKER_NAME ?? "chatmesh-control";
  }

  policy() {
    return {
      opMaxSkewMs: Number(this.env.AUTHORITY_OP_MAX_SKEW_MS ?? DEFAULTS.opMaxSkewMs),
      clockSkewMs: Number(this.env.AUTHORITY_CLOCK_SKEW_MS ?? DEFAULTS.clockSkewMs),
      leaseMs: Number(this.env.AUTHORITY_LEASE_MS ?? DEFAULTS.leaseMs),
      maxLeaseMs: Number(this.env.AUTHORITY_MAX_LEASE_MS ?? DEFAULTS.maxLeaseMs),
      operatorFencedOnly:
        this.env.AUTHORITY_OPERATOR_FENCED_ONLY === "1" ||
        this.env.AUTHORITY_OPERATOR_FENCED_ONLY === "true",
    };
  }

  async loadState(now) {
    let state = await this.ctx.storage.get("state");
    const normalized = normalizeState(state, now, this.controllerId());
    if (!state || !state.authority) {
      await this.ctx.storage.put("state", normalized);
    }
    return normalized;
  }

  async saveState(state) {
    const entries = Object.entries(state.processed ?? {});
    if (entries.length > PROCESSED_LIMIT) {
      entries.sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0));
      state.processed = Object.fromEntries(
        entries.slice(entries.length - PROCESSED_LIMIT),
      );
    }
    await this.ctx.storage.put("state", state);
  }

  async signedSnapshot(state, now) {
    const unsigned = snapshotBody(state, this.env, now);
    const signature = await hmacHex(
      this.env.CONTROL_SIGNING_KEY ?? "",
      stableStringify(unsigned),
    );
    return { ...unsigned, signature };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const now = Date.now();
    const policy = this.policy();

    if (request.method === "GET" && url.pathname === "/healthz") {
      const state = await this.loadState(now);
      const leaseActive = now <= Number(state.authority.expiresAt) + policy.clockSkewMs;
      return json({
        ok: true,
        service: "chatmesh-control-plane",
        account: this.env.ACCOUNT_LABEL ?? "unknown",
        controller: this.env.WORKER_NAME ?? "chatmesh-control",
        controllerId: this.controllerId(),
        authorityEpoch: Number(state.authority.epoch),
        authority: { ...state.authority },
        role:
          state.authority.controllerId === this.controllerId() && leaseActive
            ? "authority"
            : "standby",
        version: state.version,
        leaseActive,
        updatedAt: state.updatedAt,
      });
    }

    if (request.method === "GET" && url.pathname === "/v1/snapshot") {
      const state = await this.loadState(now);
      return json(await this.signedSnapshot(state, now));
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
      if (Math.abs(now - issuedAt) > policy.opMaxSkewMs) {
        return json({ ok: false, code: "OP_EXPIRED" }, 401);
      }
      const signedData = stableStringify({
        opId,
        type,
        authorityEpoch,
        issuedAt,
        payload,
      });
      const expected = await hmacHex(this.env.CONTROL_SIGNING_KEY, signedData);
      if (!safeEqual(signature, expected)) {
        return json({ ok: false, code: "BAD_SIGNATURE" }, 401);
      }

      // One DO storage transaction per operation; state is loaded fresh on
      // every call so controllers cannot act on stale local lease copies.
      const result = await this.ctx.storage.transaction(async (txn) => {
        const stored = await txn.get("state");
        const state = normalizeState(stored, now, this.controllerId());
        const outcome = applyOperation(
          state,
          this.controllerId(),
          { opId, type, authorityEpoch, issuedAt, payload, signature },
          now,
          policy,
        );
        if (outcome.status === 200) {
          await txn.put("state", state);
        }
        return { outcome, state };
      });

      const body = { ...result.outcome.body };
      if (result.outcome.status === 200) {
        body.snapshot = await this.signedSnapshot(result.state, now);
      }
      return json(body, result.outcome.status);
    }

    return json({ ok: false, code: "NOT_FOUND" }, 404);
  }
}

async function signedRoutingManifest(env, now) {
  const raw = env.ROUTING_MANIFEST_JSON;
  if (!raw || typeof raw !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || !Array.isArray(parsed.controllers) || parsed.controllers.length === 0) return null;
  const controllers = parsed.controllers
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
      provider: typeof item.provider === "string" ? item.provider.slice(0, 32) : "cloudflare",
    }));
  if (controllers.length === 0) return null;
  const manifestVersion = Number(parsed.manifestVersion);
  const unsigned = {
    schemaVersion: 1,
    manifestVersion: Number.isFinite(manifestVersion) ? Math.trunc(manifestVersion) : 1,
    issuer: env.WORKER_NAME ?? "chatmesh-control",
    issuedAt: new Date(now).toISOString(),
    controllers,
    policy: {
      maxAttemptsPerEndpoint: Math.min(3, Math.max(1, Number(parsed?.policy?.maxAttemptsPerEndpoint ?? 1))),
      maxTotalAttempts: Math.min(8, Math.max(1, Number(parsed?.policy?.maxTotalAttempts ?? 4))),
      requestTimeoutMs: Math.min(8000, Math.max(500, Number(parsed?.policy?.requestTimeoutMs ?? 4000))),
      failureThreshold: Math.min(10, Math.max(1, Number(parsed?.policy?.failureThreshold ?? 3))),
      cooldownMs: Math.min(120000, Math.max(1000, Number(parsed?.policy?.cooldownMs ?? 15000))),
      staleRejectMs: Math.min(60000, Math.max(1000, Number(parsed?.policy?.staleRejectMs ?? 30000))),
    },
  };
  const signature = await hmacHex(env.CONTROL_SIGNING_KEY ?? "", stableStringify(unsigned));
  return { ...unsigned, signature };
}

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/v1/routing") {
      const manifest = await signedRoutingManifest(env, Date.now());
      if (!manifest || !env.CONTROL_SIGNING_KEY) {
        return json({ ok: false, code: "ROUTING_MANIFEST_UNAVAILABLE" }, 404);
      }
      return json(manifest, 200, { "cache-control": "no-store" });
    }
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
    if (!env.CONTROL) return json({ ok: false, code: "CONTROL_BINDING_MISSING" }, 500);
    const stub = env.CONTROL.get(env.CONTROL.idFromName("global"));
    return stub.fetch(request);
  },
};

export default worker;
