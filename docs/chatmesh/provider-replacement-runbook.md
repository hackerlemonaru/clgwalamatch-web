# Provider Replacement Runbook

Goal: add, replace, drain or retire a provider account/node without changing
core chat business logic or frontend code.

## Lifecycle

```
NEW -> VERIFIED -> WARMING -> HEALTHY -> WARNING -> DRAINING -> DISABLED -> RETIRED
                    \-> QUARANTINED (operator) -> VERIFYING -> HEALTHY / DRAINING
```

- `NEW`: registered via `provider_nodes`; not eligible for traffic.
- `VERIFYING`: credential, capability, quota and minimal connectivity checks
  are recorded. `verifying -> healthy` requires `verified_at` set by
  `verifyNode`; transitioning without it fails with `VERIFICATION_REQUIRED`.
- `WARMING`: verified and owner-approved, receiving limited/no production
  assignment until readiness checks pass (use `priority` lower than stable
  nodes; selection also applies a 5-minute stabilization window after the node
  becomes healthy).
- `HEALTHY` / `WARNING`: eligible for assignment. Telemetry can move a node to
  healing/maintenance states, but operator states (draining/disabled/retired)
  are never overridden by telemetry.
- `DRAINING`: no new connections/tokens; existing sessions finish naturally or
  are closed by clients; outbox targets only serving session providers.
- `DISABLED`: no traffic; credentials retained for rollback/diagnostics.
- `RETIRED`: credentials removed from host env; row kept for audit.

## Adding a new account (steps)

1. **Credential verification** — store the new credential only in the host env
   (`.env.local`/root env) under a new `*_2`/`*_3` style variable; add the
   variable name as `secretRef` in `provider_nodes`. Never copy across accounts
   (`nodeCredential` refuses missing refs; there is no cross-account fallback).
2. **Capability discovery** — record provider kind, roles, endpoint, region,
   plan limits and quota scope in node `config`.
3. **Quota inspection** — record initial samples with
   `recordQuotaSample` (use `source:"unknown", used:null` when the provider API
   cannot measure usage; never write 0). Run
   `pnpm chatmesh:quota` (set `DATABASE_URL`) and confirm admission.
4. **Minimal connectivity test** — smallest possible authenticated check
   against the account; close the connection and confirm cleanup. No broad load
   tests against real cloud accounts.
5. **Security configuration** —
   - Ably: per-node app/key; TokenRequest capability limited to exact channels.
   - Supabase: private channels only; JWT secret in `CHAT_SUPABASE_JWT_SECRET`
     (or per-node `jwtSecretEnv`); apply `supabase/chatmesh-private-rls.sql`.
   - Laptop gateway: `GATEWAY_AUDIENCE` must equal node `config.audience` (or
     node name); `GATEWAY_VALIDATE_URL` set to the app validate route.
   - Cloudflare/other: independent credential; no shared account authority.
6. **Staging registration** —
   ```bash
   DATABASE_URL=postgres://... pnpm tsx scripts/chatmesh/register-providers.ts
   ```
   or `POST /api/admin/chatmesh/providers` with `ownerApproved: true`.
   Script records verification evidence via `verifyNode` before `healthy`.
7. **Data synchronization** (database nodes only) — standby restore from
   verified daily dump; validate row counts, checksums, schema version with
   `scripts/chatmesh/restore-test.ts --database=<loopback_db>`. Do not attach a
   second writer for an existing partition.
8. **Readiness validation** — wait stabilization window, verify telemetry
   sequence accepted, health endpoint reachable, quota admission `allow`.
9. **Gradual assignment** — lower priority initially; increase priority once
   stable. Client selection orders by safety (admission, utilization) then
   priority, so a hot node yields to a less-used node even at higher priority.
10. **Draining old node** — `POST /api/admin/chatmesh/providers/[id]/replace`
    (see route) or `transitionNode` to `draining`. Old node stops receiving new
    session tokens and outbox destinations; clients switch on next config
    refresh or reconnect.
11. **Reconciliation** — confirm outbox has no pending rows targeted at the old
    node, realtime sessions expired/closed, and data partitions have a verified
    authoritative owner and epoch before disabling.
12. **Rollback** — transition the new node to `draining`, restore old node
    from `disabled` to `verifying` and re-verify; for database ownership,
    advance writer epoch only through `chatmesh_claim_writer_epoch` and update
    `CHATMESH_WRITER_EPOCH` on the authoritative instance. Never run two
    authorities for one partition.
13. **Credential retirement** — only after reconciliation: remove the retired
    secret from host env, mark row `retired`, keep audit entries.

## Replacement API contract

`POST /api/admin/chatmesh/providers/[id]/replace` (admin + CSRF/mutation guard):

```json
{
  "expectedVersion": 3,
  "reason": "Rotate Ably account",
  "replacement": {
    "kind": "ably",
    "name": "ably-clgwalamatch-3",
    "roles": ["realtime"],
    "quotaScope": "ably:app-new",
    "secretRef": "CHAT_ABLY_API_KEY_3",
    "config": {},
    "priority": 100
  },
  "verification": {
    "checks": [
      "credential",
      "capability-discovery",
      "quota-inspection",
      "minimal-connectivity"
    ],
    "evidence": { "quotaScope": "ably:app-new" }
  }
}
```

Without `verification`, the replacement is created and left in `verifying` —
it is **never** automatically classified healthy. The old node is moved to
`draining` in the same transaction.

## Removal / quarantine

- Quarantine: `transitionNode` to `quarantined`/`disabled` with a reason;
  selection immediately excludes it. Set `quarantine_reason` for audit.
- Recovery: `verifying` -> fresh `verifyNode` evidence -> `healthy` (or
  `warning`), then observe stabilization before restoring priority.

## Emergency: no capacity remains

- Selection returns polling mode (`enabled: false`). Clients keep slow,
  visibility-aware sync (15 s thread / 4 s ringer when not connected).
- Messages remain durable in the authoritative DB; outbox rows stay pending
  with exponential backoff and are dispatched when a provider returns.
- Do not acknowledge a message before its transaction commits; clients keep
  pending queue items in IndexedDB.
- For database authority failure: writes fail closed on epoch mismatch; queue
  work at the client and recover from verified backup with an explicit epoch
  bump.
