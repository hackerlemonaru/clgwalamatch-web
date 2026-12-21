# ChatMesh Final Staging Acceptance Report

Date: 2026-12-21
Branch: `feat/chatmesh` (base `c111deb`, B89–B92 implementation commit `359b823`, outbox-coalescing/migration 0021 commit `cd6330a`, documentation commit at end of this pass)
Production: untouched — no production `main` deploy, no production DB writes. Extra spend: ₹0.
Staging target: NOVA laptop (`https://chatmesh.clgwalamatch.in`), Cloudflare staging Workers (account-local staging resources only), loopback staging data.

Status labels used throughout: **Implemented** (code/migration in branch), **Local-tested** (loopback Postgres + local Next server), **Staging-deployed** (installed on NOVA/Cloudflare staging), **Staging-verified** (observed live in staging), **Not verified** (explicit gap).

## 1. B89–B92 Hardening and Deployment

| Item                                                     | Implemented | Local-tested                                                    | Staging-deployed                                                                                                    | Staging-verified                                                                                                                                                                        |
| -------------------------------------------------------- | ----------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B89 outbox/retention correctness + migration `0018`      | Yes         | Yes (`outbox`, replication/checkpoint tests)                    | Yes (migration applied; final migration count 22; outbox worker bundle fixed for ESM `__dirname`)                   | Worker `chatmesh-outbox-worker=active`; NOVA memory policy currently logs `deferred by NOVA: defer_optional_jobs`                                                                       |
| B90 control-plane/authority hardening + migration `0019` | Yes         | Yes (`authority-hardening.test.ts`, `worker-authority.test.ts`) | Yes (migration applied; Worker B deployed)                                                                          | Worker B live verification below; primary A receipt confirms standby epoch 3                                                                                                            |
| B91 recovery-target policy + migration `0020`            | Yes         | Yes (`authority-hardening.test.ts` 2/2; replication tests)      | Yes (migration applied; `partition_recovery_policies` exists, empty → default policy)                               | Policy default only; no remote target enabled on NOVA, so end-to-end target behavior is **not** staging-verified                                                                        |
| B92 second corrected staging Worker                      | Yes         | Yes (`worker-authority.test.ts` 4/4)                            | Yes: `https://chatmesh-control-plane-staging-b.jc-bose.workers.dev`, version `99d06129-cc50-459b-b837-e9d73ef9d740` | Yes, live verification `.secrets/cloudflare-staging-b-verification.json`                                                                                                                |
| B93 outbox hint coalescing + bounded retention (`0021`)  | Yes         | Yes (`outbox-coalescing.test.ts` 5/5)                           | Yes (commit `cd6330a`): migration `0021`, API `.next` and outbox bundle deployed; 22 migrations                     | Migration/index verified; local tests verify 2,000 offline messages → 1 pending hint, outage/retry, crash lease, supersede, retention; NOVA optional dispatch deferred by memory policy |

Worker B verification (2026-12-21T13:27:00Z): health before `role=authority`, `authorityEpoch=1`, `leaseActive=true`; signed snapshot true; normal failover **409** `AUTHORITY_CHANGES_PAUSED_REQUIRES_FENCED_RECOVERY`; explicit signed fenced recovery **200** `{ok:true, authorityEpoch:2}`; placement **200** `ok:true`; stale epoch **409** `STALE_EPOCH`. Primary A reported `role=standby`, `authorityEpoch=3`. No custom consensus or automatic promotion was added. Cloudflare C remains a healthy provider candidate with no deployed control endpoint in this pass; only Workers A and B are staging-deployed.

## 2. NOVA Staging Deployment (Task 2)

### Prechecks and safety

- Read-only precheck captured host load 0.01, ~2,430 MiB available, swap 0, all existing services active, 18 migrations, 1,000 users / 900 messages / 16 provider nodes.
- Rollback directory: `/var/lib/chatmesh/rollback/pre-final-20261221T134100Z`.
- No reboot; SSH, cloudflared, swap, ZRAM, MGLRU and memory settings unchanged.

### Build and migrations

- `npx next build` passed (build ID `uOYw3UFqB7CjsciilBcyx`); NOVA standalone build hit Windows EPERM symlink (even elevated), so API was assembled from the fresh `.next` plus the prior standalone `server.js`/`node_modules`; API `server.js` hash unchanged (`9f75b08…`).
- Migrations **0018, 0019, 0020** applied in the B89–B92 deploy; migration **0021** applied in the `cd6330a` deploy; `drizzle.__drizzle_migrations` count **22**.
- Verified present: `replication_changes`, `replication_work`, `replication_target_checkpoints`, `partition_recovery_policies`, `account_erasure_requests`.
- Deployed bundle hashes: gateway `2d4825d…` (unchanged from Phase 4B), API server `9f75b08…`, outbox `e57e477…`, backup `7d120f0…`, quota `b98e211…`. Outbox bundle initially failed with `__dirname is not defined in ES module scope`; fixed with an esbuild banner (`fileURLToPath`/`dirname`) and redeployed active.

### Backup finding and verification

- The old deployed backup binary (pre-`c111deb`) produced a manifest **checksum mismatch** during the pre-deploy backup restore test. Root cause was a checksum timezone/format fix landed in `c111deb`; row counts still matched.
- Rebuilt/deployed the fixed backup bundle, created `cwm-daily-20261221T134648Z.cwm.enc`, downloaded to `.secrets/backups/nova-final/`, and ran local `restore-test`: **PASS** — 9,096 rows, 16 tables, **14/14 critical checksums**, preserved `admin_audit_log=403`. Evidence `.secrets/nova-final-restore-fixed.log`.

### Post-deploy checks (staging-verified)

- Active: `chatmesh-pg`, `chatmesh-gateway`, `chatmesh-api`, `chatmesh-agent`, `chatmesh-outbox-worker`, `nova-cloudflared`; timers `chatmesh-backup-checkpoint.timer`, `chatmesh-backup-daily.timer`, `chatmesh-quota.timer` scheduled (checkpoint ~10 min, daily ~13 h, quota ~10 min).
- API `/healthz` and `/readyz` OK (`db=up`, mode `probe`, latency 2 ms, pendingDeletions 0); public `https://chatmesh.clgwalamatch.in/healthz` OK; gateway health OK (`audience=laptop-ws-gateway`, 0 connections, 0 pending, maxConnections 750).
- Aux controller admission true for providers A/B/C, observed `authorityEpoch=4` after Worker B recovery.
- Quota timer ran 14:01:20Z: 34 latest samples, 28 unknown/null (unknown ≠ zero); 16 provider nodes registered.
- Outbox worker active. The bounded smoke initially left 133 pending hint rows under the pre-fix code. At the 0021 deploy precheck (2026-12-21T15:37:33Z) pending hints were **0**; migration `0021` deleted 0 duplicate rows and created `outbox_events_pending_dedupe_unique`. After restart pending was 0. NOVA's existing memory policy sets `defer_optional_jobs=true`, so the worker logs `deferred by NOVA: defer_optional_jobs`; coalescing behavior is verified by local tests, not live NOVA dispatch.
- **Not enabled on NOVA:** `CHATMESH_APP_MESH`/`CHATMESH_DB_NODES` unset; replication scheduler is deployed but idle (`replication_changes` capture only, 0 targets). Single-DB routing verified; multi-node replication lag is **not** staging-verified.

### 2.1 Final NOVA revision and controller state (checked 2026-12-21T15:37Z–15:40Z)

- **Deployed code revision:** `cd6330a49f5e66db96c054bb27816580541563ac` (`feat/chatmesh`; recorded at `/home/aru/chatmesh-final/deployed-commit.txt` and `deploy-20261221T153733Z.log`). API uses the fresh `.next` from this commit with unchanged `server.js` hash `9f75b0818a9f28dc5bb9b957e0c9b2624f144840ac8a853df8aed7c54c721165`; rebuilt outbox bundle hash `c1ef67a814d8ae53aac9d97508ce518561990f331de854acfc86570f83199d62`; migration `0021` file hash `1323ccbba6cf71f0a700488291c5a0e4e347e38b78369901e7d90374a921852c`.
- **Migrations:** 22 (`0021` inserted into `drizzle.__drizzle_migrations`); `outbox_events_pending_dedupe_unique` present (=1); pending hints before/after = 0/0.
- **Health:** all services active (`chatmesh-pg`, `chatmesh-gateway`, `chatmesh-api`, `chatmesh-agent`, `chatmesh-outbox-worker`, timers `chatmesh-backup-checkpoint`, `chatmesh-backup-daily`, `chatmesh-quota`, `nova-cloudflared`); API `/api/healthz` and `/api/readyz` OK (`db=up`, `mode=probe`, `pendingDeletions=0`, latency 1,533 ms cold); public `/healthz` and localhost gateway health OK (`connections=0`, `pending=0`, `maxConnections=750`); available memory 2,467 MiB, swap used 0 B, ZRAM 676 KiB (unchanged).
- **Cloudflare controllers:** only two are deployed: A (`chatmesh-control-plane-staging.jc-bose.workers.dev`) reports `role=standby`, `authorityEpoch=3`, `leaseActive=false`, version 6; B (`chatmesh-control-plane-staging-b.jc-bose.workers.dev`, observer/fenced-only version `99d06129-cc50-459b-b837-e9d73ef9d740`) reports `role=standby`, `authorityEpoch=2`, `leaseActive=false`, version 2. Both share the same Cloudflare account quota. **Neither reported an active authority lease at this snapshot.** Observer mode is **not** automatic multi-controller failover: normal authority changes on B remain paused until explicit signed fenced recovery. Controller C (`chatmesh-control-plane-staging-c.jc-bose.workers.dev`) is undeployed (health returns 404) and remains only a provider candidate.
- Bounded smoke (Task 3): 50 users, 400/400 OK, 0 429, 0 5xx, p95 2,720 ms; available memory min ~2,301 MiB; swap 0; ZRAM swap unused; temp 38–40 °C; all services active after. Detail in `final-nova-performance-report.md`.
- NOVA gateway code hash unchanged from Phase 4B verification; gateway health checked, but full live NOVA WebSocket revalidation was **not** rerun this pass.

## 3. Task 1 — Capacity (summary)

Full report: `final-capacity-report.md`.

- Local distinct-user staged load 50/100/200/500: **1,200/1,600/1,600/4,000** attempts, all OK, 0 429, 0 5xx; message commits/s **15.20 / 16.99 / 17.71 / 15.47**; p95 **542 / 974 / 1,997 / 5,996 ms**.
- 60-minute soak (50 users, 35 s think): 40,472 attempted, 40,422 OK, **50 HTTP 429 (auth_session only)**, 0 HTTP 5xx, 0 other; p50 32 ms, p95 487 ms, p99 737 ms; 5,559 messages committed; success rate **99.88%**. The 429s were caused by the harness polling `GET /api/auth/get-session` every ~35 s against Better Auth's in-memory 100 requests/60 s per-IP-path rolling limiter; after exactly 100 calls per user all 50 users got 429 near minute 57. Production rate limits were **not** weakened. The harness now checks the session once at start and every 5 minutes. See `final-capacity-report.md` §4.
- Integrity corrected run-wide SQL (`.secrets/load-integrity-corrected.json`, run `mxxcdx6m`): 250 conversations, 5,559 messages, 16,677 events; 0 duplicate canonical IDs, 0 duplicate client IDs, 0 event sequence gaps, 0 missing event sequences, 0 stream mismatches, 0 missing or orphan message events, 0 duplicate receipt events, 0 receipt watermark regressions, 0 inbox projection mismatches, 5,559 captured message inserts; replication targets/checkpoints 0 (single-DB, unknown lag not zero). Legacy message-only gap fields in `.secrets/final-load-full.json` were corrected to 0 with an `integrityCorrection` note.
- Per-service/per-DB 100/250/500 DAU tables, reserve margins, exhaustion behavior, DatabaseMesh overhead estimates, Neon storage/replication-log evidence, Ably 93% alert investigation and unknowns are in the capacity report. Cloud usage remains unknown where providers do not expose reliable data.

## 4. Task 3 — Load/Soak, Realtime, and Browser E2E

### 4.1 Real-time (Task 4, minimal live verification)

- Targeted realtime tests **19/19 PASS**: `connection-manager.test.ts` 9, `allocation.test.ts` 1, `realtime.test.ts` 5, `token.test.ts` 4.
- Live minimal verification `.secrets/verify-realtime-final.json`: Ably app1 **PASS** 2,852 ms, Ably app2 **PASS** 1,671 ms, Supabase primary **PASS** 1,111 ms, Supabase project_3 (private-only Broadcast + ES256 JWT) **PASS** 1,269 ms. Each published and delivered through scoped tokens; no high-volume live Ably traffic.
- `registry-selection` reported `polling:` locally because local `cwm_final` has no `provider_nodes` rows; this is expected locally and **not** a live failover test. Registry failover/reassignment logic is covered by allocation/tests; NOVA aux admission true for A/B/C.
- Ably 93% alert: investigated from Ably day stats — synthetic probe channels (1,316/1,305 opened; peak 878/868 channels vs 500 free limit) with only 1–2 connections and mean ~1.32 channels. Final probes reuse scoped channels; alert is not production growth. Details in `final-capacity-report.md`.

### 4.2 Browser E2E (Task 5)

Harness: `scripts/chatmesh/browser-e2e.mjs` + deterministic fixture `scripts/chatmesh/e2e-fixture.ts`; evidence `.secrets/browser-e2e-final.json` / `.log`; **21/21 PASS** on Chromium via CDP at `http://127.0.0.1:3100` with loopback DB:

- UI login, discover/photos, pass advances deck, inbox, conversation open, calls controls present/enabled (no LiveKit room), photo render, message send, reload persistence, offline queue pending/recovered, Chromium mobile viewport 390×844 usability, second tab same conversation, repeated SPA navigation with no connection leak, session revocation redirect, account switch, logout, logged-out redirect, account deletion UI, deleted account login denied, discover blocking via safety sheet, unmatch removes conversation.
- **Not verified in browser:** actual media **upload** (photo render used fixture data, upload step absent), live browser provider switching/leader election (no local provider_nodes), real call media/LiveKit room, physical Android device (none available; only Chromium mobile emulation).

### 4.3 60-minute soak

See `final-capacity-report.md` and `.secrets/final-load-full.json` for exact counts and corrected checks. **40,472 attempted; 40,422 OK; 50 HTTP 429 (all `auth_session`); 0 HTTP 5xx; 0 other; p50 32 ms, p95 487 ms, p99 737 ms; 5,559 messages committed (0.026 msg/s average over the hour); harness RSS max 299 MiB; no safety stop.** Outbox pending grew 3,040 → 13,045 (+10,005) under the pre-fix code; root cause and fix are in §4.4. Replication target lag remained **null/unknown** (no remote target).

### 4.4 Outbox backlog investigation and fix (B93)

- **Cause:** `enqueueOutbox` coalesced only when an existing row was `pending` with `lease_until IS NULL` and `available_at <= now()`. Dispatch retry/offline backoff set a future `available_at`, and there was no pending dedupe unique index. Every message/receipt therefore inserted another pending hint while older hints sat in backoff. In the soak, 50 offline synthetic users had no active realtime session; dispatch found no eligible realtime provider, incremented attempts and backed off, so 5,559 messages plus 5,559 delivered + 5,559 read receipt events produced **+10,005 pending rows** (3,040 → 13,045). Before the fix 13,045 pending rows shared 500 dedupe keys across 500 recipients; 11,421 were load hint rows (`message.created` 4,376, `receipt.read` 4,064, `receipt.delivered` 2,981); maximum attempts 20. These hints duplicated only sync triggers, never canonical messages.
- **Separation:** canonical messages/events/inbox, deletion jobs, media cleanup and moderation rows are durable and untouched. `outbox_events` rows are disposable content-free sync hints (`v,kind,conversationId,seq,at,idempotencyKey`); the client uses a hint to call `/api/chatmesh/sync?after=`.
- **Fix (`cd6330a`):** partial unique index on pending `dedupe_key` + `ON CONFLICT` upsert (migration `0021`); one pending coalesced hint per recipient with updated payload/`coalesced_count`; dispatch returns immediately when no eligible provider or zero active realtime sessions; offline targets release pending with `recipient_offline` backoff instead of marking published; lease-locked release supersedes older hints safely; maintenance prunes published hints and stale pending/leased hints older than 7 days via `pruneNotificationHints`.
- **Measured after optimization (`.secrets/outbox-after.json`, `.secrets/outbox-test.log`, 5/5 tests):** 2,000 offline messages → **1** pending hint (`coalesced_count=1999`), 2,000 canonical messages and 2,000 events preserved, 0 dispatch claims while offline, cursor sync recovered all 2,000 messages in 10 pages, and reconnect yielded **1** coalesced publication. Provider outage/retry retained 1 hint at latest sequence; crash with expired lease recovered; older hint superseded; stale retention pruned old hints while keeping fresh hints and canonical data. Local pre-fix cleanup of `cwm_final` reduced 13,045 → 1,051 pending hints; NOVA deploy precheck showed 0 pending.
- **Post-fix HTTP smoke** (rebuilt `cd6330a` local server, fresh 22-migration DB, `.secrets/after-load-smoke.json`): 50 users, 750/750 OK, 0 429/0 5xx, 50 session checks total, 100 messages committed, pending hints 1→51 (+50 = 1 per recipient, max=min=1); pre-fix averaged ~1.8 pending rows per message.

### 4.5 Rate-limiter 429 investigation

- **Limiter:** Better Auth default in-memory rolling-window limiter in `lib/auth/server.ts`: `window: 60`, `max: 100` per IP+path, with custom tighter rules (sign-in 10/min, sign-up 5/h). Rolling window resets only after a gap ≥60 s.
- **Cause:** the soak harness called `GET /api/auth/get-session` every ~35 s loop; each user's window never reset, so the 101st call per IP+path returned HTTP 429. All 50 users reached this near minute 57 (50 × 1 = 50 responses). Direct curl verified 101 rapid calls → 429 at request 101 and independent per-IP counters. No 5xx or other failures occurred.
- **Fix:** harness checks the session once at startup and every 5 minutes (12 calls/hour per active user; far below 100/min). Production limiter settings were left unchanged.

## 5. Task 6 — NOVA-Independent DR Restore Drill

Evidence: `.secrets/dr-final.json`, `.secrets/dr-verify.log`, `.secrets/dr-restore.log`; isolated offsite copy `.secrets/offsite-isolated/`.

- Fixture DB `cwm_dr_source` contained 2 messages, 2 events, receipts, an idempotency key, deletion tombstone + deleted user, revoked realtime session, provider node and database placement.
- Encrypted backup written to isolated offsite dir; a post-backup message was inserted, then the source DB was **dropped**.
- Restored into `cwm_dr_restore` without source/NOVA dependency via `restore-test` (audit DB `cwm_test`): **PASS** — 18 rows, 13 tables, 14/14 critical checksums, all category checks true (messages/events/receipts/idempotency/tombstones/revocations/provider registry/placement); post-backup message absent (RPO gap measured, not hidden).
- Measured **RPO 22,466 ms**, **RTO 5,258 ms** on the fixture. **Not a zero-loss guarantee:** asynchronous backup cadence means writes after the last backup can be lost; production RPO depends on backup schedule and WAL/checkpoint cadence.

## 6. Task 7 — Final Checks and Artifacts

- **Checks: PASS on clean isolated loopback DB `cwm_final_test` (22 migrations, recreated empty, single non-overlapping run): `npx tsc --noEmit` exit 0; `npx eslint .` exit 0; `npx vitest run` 38 files / 199 tests passed (including new `outbox-coalescing.test.ts` 5/5); `npx next build` exit 0.** Browser E2E was also rerun on the rebuilt `cd6330a` server with a fresh 22-migration DB: **21/21 PASS** (`.secrets/browser-e2e-final.json` / `.log`).
- Secret scan: **PASS** — 457 tracked + new non-ignored files scanned, 34 `.env.local` secret values checked, 0 hits (live key/token/private-key/password-URL patterns and exact env-value matches; known env-interpolated example in `docker-compose.yml` excluded). `.env.local` and `.secrets/` are ignored and not committed.
- Fresh migration rehearsal: **PASS** — empty `cwm_migrate_final` applied all **22** migrations (`applied:22, skipped:0`), `drizzle.__drizzle_migrations` = 22, `outbox_events_pending_dedupe_unique` present.
- Audit updated: `docs/chatmesh/complete-bug-audit.md` (B89–B92 rows plus final verification summary; superseded B65/B70 notes retained).
- Final docs created: `final-staging-acceptance-report.md`, `final-capacity-report.md`, `final-nova-performance-report.md`, `production-readiness-checklist.md`.
- New reusable scripts: `scripts/chatmesh/e2e-fixture.ts`, `scripts/chatmesh/final-load.ts`, `scripts/chatmesh/dr-fixture.ts`, `scripts/chatmesh/browser-e2e.mjs`; updated `scripts/chatmesh/verify-realtime.ts` for multiple Supabase projects/private project_3 ES256.
- Final checkpoint commits on `feat/chatmesh`; pushed to remote feature branch. Production `main` not deployed.

## 7. Explicit Gaps / Not Verified

1. **Multi-node DatabaseMesh replication lag / target failover is not staging-verified:** NOVA runs single-DB with `CHATMESH_APP_MESH` unset; scheduler deployed but no targets. Covered only by local tests; load harness records `replicationLagMs: null` (unknown).
2. **NOVA is not production-sized:** 3.3 GiB RAM laptop; only bounded 50-user smoke run under auto-stop; no 500-user or 60-minute soak on NOVA (substantial load kept local/mock per instruction).
3. **Live Neon idle-suspend/compute under B89–B92 not re-measured:** prior Phase 4C observed ~315 s suspend; current cloud compute usage unknown.
4. **Browser E2E gaps:** actual media upload, live registry/provider switching and leader election in browser, real LiveKit call media; physical Android unavailable (mobile is Chromium emulation only).
5. **NOVA gateway full live WebSocket revalidation not rerun** this pass; only health check + unchanged hash from Phase 4B verification.
6. **Ably channel count:** free 500 concurrent channel limit was exceeded by synthetic probes (peak 878/868); requires channel hygiene in staging scripts and placement balancing; not reproduced under final minimal probes.
7. **Backup RPO is non-zero:** measured 22.5 s on a tiny fixture; actual production RPO depends on schedule/load. Old deployed backup checksum bug resolved by deploying fixed bundle; any pre-fix backups should be re-created or verified with new binary.
8. **Quota unknowns:** 28/34 NOVA samples unknown; cloud billing counters not queried; unknown ≠ zero.
9. **Outbox dispatch on NOVA is currently deferred** by the host memory policy (`defer_optional_jobs=true`); the new coalescing/retention code and migration are deployed, but live NOVA provider dispatch was not exercised. Local tests cover offline recovery, online delivery path, retries, provider outage and crash/expired lease.
10. **Control-plane authority:** at the final snapshot both A and B reported `standby` with inactive leases; observer B is not automatic failover, and controller C is undeployed (404). No production cutover or multi-controller promotion was performed.
11. **Neon free compute/storage risk at 500 DAU:** capacity report forecasts exhaustion of free Neon compute/storage under moderate/heavy continuous activity; cloud usage remains unknown and no paid upgrade was made.
