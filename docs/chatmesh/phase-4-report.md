# ChatMesh Phase 4 Report

Date: 2026-12-21
Branch: `feat/chatmesh` (base Phase 3 commit `a363a57`)
Migration: `drizzle/0016_chatmesh_phase4.sql` (applied to local `cwm_test` and `cwm`; **not** applied to production, and **not yet** applied to NOVA staging)

## 1. Scope and outcome

Phase 4 implemented quota-aware distributed infrastructure, session-aware
realtime routing, a centralized browser connection manager, gateway hardening,
DatabaseMesh writer fencing, provider verification workflow, adaptive outbox
dispatch, stronger backup verification and quota collection.

Production `main`, production database records and production deployments were
not touched. All new recurring infrastructure spend is ₹0.

### Implemented in code

| Area                                                                                                                                      | Files                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Quota engine (unknown=NULL, 60/70/75/80/90 thresholds, reserve, admission ranking, forecast)                                              | `lib/chatmesh/quota/engine.ts`, `quota/engine.test.ts`                                                                          |
| Registry (verify-before-healthy, atomic reservations, latest-2 samples, operator states not overridden)                                   | `lib/chatmesh/registry.ts`, `registry.test.ts`                                                                                  |
| DatabaseMesh fencing (`chatmesh_assert_writer_epoch`, writer epoch assertion in chat mutations)                                           | `lib/chatmesh/core/chat.ts`, `drizzle/0016_chatmesh_phase4.sql`                                                                 |
| Realtime session leases + routes                                                                                                          | `lib/chatmesh/realtime/session.ts`, `app/api/chatmesh/realtime/session/route.ts`, `app/api/chatmesh/realtime/validate/route.ts` |
| Session-aware dispatch, per-destination deliveries, partial success, coalescing, lease tokens                                             | `lib/chatmesh/realtime/dispatch.ts`, `core/chat.ts`                                                                             |
| Realtime token hardening (aud, sid, iat, jti, Supabase private JWT, per-node credentials)                                                 | `lib/chatmesh/realtime/token.ts`, `adapters.ts`, `realtime/token/route.ts`                                                      |
| Provider selection (safety before priority, stabilization window, Supabase private-only)                                                  | `lib/chatmesh/realtime/select.ts`                                                                                               |
| Centralized browser connection manager + tab leader election                                                                              | `lib/chatmesh/realtime/connection-manager.ts`, `client.ts`, `connection-manager.test.ts`                                        |
| Gateway hardening (expiry timer, audience, revocation validation, heartbeat/pong timeout, backpressure, pending limits, subscription cap) | `services/laptop-gateway/server.mjs`, `server.test.ts`                                                                          |
| Telemetry sequence/replay/staleness protection                                                                                            | `app/api/chatmesh/node/telemetry/route.ts`, `services/laptop-gateway/nova-node-agent.mjs`                                       |
| Rate-limiter fallback (fail-closed in production by default)                                                                              | `lib/ratelimit.ts`                                                                                                              |
| Adaptive outbox scheduling                                                                                                                | `scripts/chatmesh/outbox-worker.ts`                                                                                             |
| Backup guards, integrity checks, recoverable flag, schema version                                                                         | `scripts/chatmesh/backup.ts`, `backup-lib.ts`, `restore-test.ts`                                                                |
| Quota collector (Ably new limits/channels/MAU, unknown↔null, Neon org_id, Supabase unknown)                                               | `scripts/chatmesh/collect-quota.ts`                                                                                             |
| Registration and replacement require recorded verification evidence                                                                       | `scripts/chatmesh/register-providers.ts`, `app/api/admin/chatmesh/providers/[id]/replace/route.ts`                              |
| Logout/account deletion realtime revocation                                                                                               | `app/(app)/settings/sign-out-button.tsx`, `server/actions/account.ts`                                                           |
| Supabase private-channel RLS                                                                                                              | `supabase/chatmesh-private-rls.sql`                                                                                             |

### Verification performed on 2026-12-21

- `npx tsc --noEmit` — pass (exit 0).
- `npx eslint .` — pass (exit 0).
- `pnpm build` — pass (exit 0).
- `TEST_DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm_test npx vitest run`
  — **23 files, 138 tests passed**.
- Local gateway load test 25/50/100/200/500 concurrent connections — all
  connected, all hint frames delivered, memory 60→70 MiB, zero connections
  left after teardown. See `load-test-results.md`.
- Migration `0016` applied to local `cwm_test` and `cwm`, and recorded in
  `drizzle.__drizzle_migrations` with hash
  `a372c954de7fb525ac690ecd9bfb0f2ec2dafb05408268e40c27f98b84247399`.

### What is not completed or not verified

These are real gaps and must not be treated as done:

1. **Cloudflare control-plane Worker + Durable Objects were not deployed** to
   the three Cloudflare accounts. No Worker/DO code was created or published in
   this pass. The three control-plane accounts remain verified candidates, not
   active infrastructure.
2. **Neon account 2** (`org-sweet-shape-38461797`) still has no project. No
   project was created in this pass, so it is a verified ready account, not an
   active node. Account 3's project (`ymca`) was intentionally not modified.
3. **Supabase JWT secret** is not exposed by the Management API. Private
   channels require `CHAT_SUPABASE_JWT_SECRET`; until it is set, `select.ts`
   excludes Supabase from realtime selection (never public broadcast). The RLS
   SQL file is written but was not applied to the remote projects.
4. **NOVA staging database** has not had migration 0016 applied and the updated
   gateway/agent have not been deployed to NOVA in this pass.
5. **Browser E2E and physical Android WebView tests** were not run. Tab
   coordination is covered by unit tests with a fake BroadcastChannel; the
   Android WebView fallback is one tab-local connection.
6. **Full cloud load tests** against real Ably/Supabase were intentionally not
   run (Ably incident). All load measurements are local gateway tests.
7. **Backup streaming**: daily dumps are chunked in SQL but still buffered in
   memory for gzip+encryption, now guarded by `BACKUP_MAX_PLAIN_MB` (default
   512). True streaming encryption is not implemented.
8. **Production rollout** requires explicit authorization and is untouched.

## 2. Ably incident findings (Dec 20, 2026)

See `provider-capacity-report.md` for full detail. Summary:

- Apps: `1JUWTw` (account `EkSxWA`, renu8059r@gmail.com) and `yldTEA`
  (account `1F4_Yw`, userkalihat@gmail.com).
- Free plan limits (Nov 2026 pricing): 500 concurrent connections, 500
  concurrent channels, 500 MAU, 6M messages/month per app.
- Peak connections: 1 on each app (opened 4 / 3) — no connection leak evidence.
- Peak channels: **878** and **868** (opened 1316 / 1305) — above the 500
  channel limit. Token requests 1210/1212; messages 1819/1809 (122/132 refused);
  MAU 3 on each app.
- Root cause of channel amplification: outbox dispatch and `publishUserHint`
  fanned out to every eligible provider and to both conversation and user
  channels. The 93% alert most plausibly corresponded to concurrent channels
  (465/500) mid-test; the exact alert metric was not available through the API.
- Fix: session leases + session-aware dispatch (only serving providers),
  per-destination delivery tracking, event coalescing, typing rate limit,
  bounded token cache (256 entries), single shared browser connection per user
  per tab and per browser via tab leader election.

## 3. Configuration changes required for activation

```bash
# App server (set only in host env, never committed)
CHAT_REALTIME_TOKEN_SECRET=<independent random secret>
CHAT_CHANNEL_SECRET=<independent random secret>
CHAT_SUPABASE_JWT_SECRET=<from Supabase project settings, per project>
CHATMESH_WRITER_EPOCH=1
CHATMESH_PARTITION=default
RATE_LIMIT_FAIL_CLOSED=1            # default in production
OUTBOX_POLL_MS=2000
OUTBOX_MAX_IDLE_MS=30000
BACKUP_MAX_PLAIN_MB=512
BACKUP_MIN_FREE_MB=512

# Laptop gateway
GATEWAY_AUDIENCE=laptop-ws-gateway  # must match node config.audience
GATEWAY_VALIDATE_URL=https://<app>/api/chatmesh/realtime/validate
GATEWAY_VALIDATE_INTERVAL_MS=60000
GATEWAY_MAX_CONNECTIONS=750
GATEWAY_MAX_PENDING=250
GATEWAY_MAX_PENDING_PER_IP=20
GATEWAY_MAX_SUBSCRIPTIONS=50
GATEWAY_MAX_BUFFERED_BYTES=524288
GATEWAY_HEARTBEAT_MS=30000
GATEWAY_PONG_TIMEOUT_MS=75000
```

In this repository the Cloudflare domain token (`cfut_...`) is stored only in
gitignored `.secrets/cf-domain-token.txt`, `.env.local` and
`.secrets/deploy/chatmesh.env` under `CHAT_CF_DOMAIN_API_TOKEN`; the value is
not present in any tracked file or document.
