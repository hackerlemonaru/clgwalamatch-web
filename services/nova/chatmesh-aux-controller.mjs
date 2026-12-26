#!/usr/bin/env node
/**
 * ChatMesh laptop auxiliary controller (Task 6).
 *
 * Runs on NOVA as an optional control-plane participant/coordinator. It never
 * replaces the Cloudflare controllers and never assumes they are one
 * consistent cluster: it reads signed snapshots, selects the highest signed
 * (authorityEpoch, version), reports reconciliation, and can hold a bounded
 * controller lease while performing signed operations.
 *
 * Usage:
 *   node chatmesh-aux-controller.mjs --status
 *   node chatmesh-aux-controller.mjs --lease=60
 *   node chatmesh-aux-controller.mjs --reconcile
 *   node chatmesh-aux-controller.mjs --admit=<providerId>
 *
 * Env:
 *   CHATMESH_CONTROL_URL_A / _B / _C
 *   CHATMESH_CONTROL_SIGNING_KEY
 *   CHATMESH_AUX_HOLDER_ID (default nova-aux)
 */
import { createHmac, createHash, randomUUID } from "node:crypto";

const args = process.argv.slice(2);
function flag(name) {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return null;
  if (hit === `--${name}`) return "true";
  return hit.slice(`--${name}=`.length);
}

const SECRET = process.env.CHATMESH_CONTROL_SIGNING_KEY ?? "";
const HOLDER = process.env.CHATMESH_AUX_HOLDER_ID ?? "nova-aux";
const ENDPOINTS = ["A", "B", "C"]
  .map((label) => ({ label, url: process.env[`CHATMESH_CONTROL_URL_${label}`] }))
  .filter((item) => Boolean(item.url))
  .map((item) => ({ ...item, url: item.url.replace(/\/$/, "") }));
if (!SECRET || ENDPOINTS.length === 0) {
  console.error("chatmesh-aux-controller: CHATMESH_CONTROL_SIGNING_KEY and at least one CHATMESH_CONTROL_URL_* are required");
  process.exit(2);
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}
const sign = (data) => createHmac("sha256", SECRET).update(data).digest("hex");
function verifySnapshot(snapshot) {
  const { signature, ...unsigned } = snapshot ?? {};
  return typeof signature === "string" && signature === sign(stableStringify(unsigned));
}
function hashPayload(payload) {
  return createHash("sha256").update(stableStringify(payload ?? {})).digest("hex");
}
async function fetchSnapshot(endpoint) {
  const res = await fetch(`${endpoint.url}/v1/snapshot`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`snapshot_http_${res.status}`);
  const snapshot = await res.json();
  if (!verifySnapshot(snapshot)) throw new Error("snapshot_bad_signature");
  return snapshot;
}
async function collect() {
  const results = await Promise.allSettled(ENDPOINTS.map(fetchSnapshot));
  const snapshots = [];
  const unavailable = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") snapshots.push(result.value);
    else unavailable.push(ENDPOINTS[index].label);
  });
  return { snapshots, unavailable };
}
function select(snapshots) {
  if (snapshots.length === 0) return null;
  const sorted = [...snapshots].sort(
    (a, b) => b.authorityEpoch - a.authorityEpoch || b.version - a.version || a.account.localeCompare(b.account),
  );
  const top = sorted[0];
  const conflict = snapshots.some(
    (item) =>
      item.authorityEpoch === top.authorityEpoch &&
      (item.version !== top.version || hashPayload(item.payload) !== hashPayload(top.payload)),
  );
  return { snapshot: top, conflict };
}
async function operate(label, input) {
  const endpoint = ENDPOINTS.find((item) => item.label === label);
  if (!endpoint) throw new Error(`unknown_controller:${label}`);
  const opId = `aux_${randomUUID()}`;
  const issuedAt = Date.now();
  const payload = input.payload ?? {};
  const envelope = {
    opId,
    type: input.type,
    authorityEpoch: input.authorityEpoch,
    issuedAt,
    payload,
    signature: sign(stableStringify({ opId, type: input.type, authorityEpoch: input.authorityEpoch, issuedAt, payload })),
  };
  const res = await fetch(`${endpoint.url}/v1/op`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope),
    signal: AbortSignal.timeout(8000),
  });
  return { httpStatus: res.status, body: await res.json().catch(() => ({ ok: false })) };
}

async function main() {
  const { snapshots, unavailable } = await collect();
  const selected = select(snapshots);
  const status = {
    holder: HOLDER,
    endpoints: ENDPOINTS.map((e) => e.label),
    available: snapshots.map((s) => ({
      account: s.account,
      controller: s.controller,
      authorityEpoch: s.authorityEpoch,
      version: s.version,
      expiresAt: s.expiresAt,
      valid: verifySnapshot(s),
    })),
    unavailable,
    selected: selected
      ? {
          account: selected.snapshot.account,
          authorityEpoch: selected.snapshot.authorityEpoch,
          version: selected.snapshot.version,
          conflict: selected.conflict,
        }
      : null,
  };

  const admitProvider = flag("admit");
  if (admitProvider) {
    if (!selected) {
      status.admission = { admitted: false, code: "control_plane_unavailable_no_valid_snapshot" };
    } else {
      const { snapshot } = selected;
      const breaker = snapshot.payload?.circuitBreakers?.[admitProvider];
      const quota = snapshot.payload?.quotaReservations?.[admitProvider];
      if (breaker?.state === "open") status.admission = { admitted: false, code: "CIRCUIT_OPEN" };
      else if (quota && quota.reserved + 1 > quota.limit) status.admission = { admitted: false, code: "QUOTA_EXHAUSTED" };
      else status.admission = { admitted: true, source: snapshot.account, authorityEpoch: snapshot.authorityEpoch };
    }
  }

  const leaseTtl = flag("lease");
  if (leaseTtl && selected && !selected.conflict) {
    const ttlSeconds = Math.max(5, Math.min(300, Number(leaseTtl) || 60));
    status.lease = await operate(selected.snapshot.account, {
      type: "lease.acquire",
      authorityEpoch: selected.snapshot.authorityEpoch,
      payload: { holderId: HOLDER, ttlSeconds },
    });
  }

  if (flag("reconcile") && selected && !selected.conflict) {
    const top = selected.snapshot;
    const updated = [];
    for (const endpoint of ENDPOINTS) {
      const current = snapshots.find((s) => s.account === endpoint.label);
      if (!current) continue;
      if (
        current.authorityEpoch > top.authorityEpoch ||
        (current.authorityEpoch === top.authorityEpoch && current.version >= top.version)
      ) {
        continue;
      }
      const result = await operate(endpoint.label, {
        type: "snapshot.update",
        authorityEpoch: top.authorityEpoch,
        payload: { ...top.payload, replicatedVersion: top.version },
      });
      if (result.body?.ok) updated.push(endpoint.label);
    }
    status.reconcile = { source: top.account, authorityEpoch: top.authorityEpoch, updated };
  }

  console.log(JSON.stringify(status, null, 2));
}

main().catch((error) => {
  console.error("chatmesh-aux-controller failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
