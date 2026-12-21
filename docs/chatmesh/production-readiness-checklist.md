# ChatMesh Production Readiness Checklist

Date: 2026-12-21
Branch: `feat/chatmesh` (staging acceptance pass). Production `main`: **not touched**; **NO-GO for production promotion right now** until the open gates below are closed and staging is re-verified with the final code.
Status legend: ☑ done/verified; ◐ partial or limited scope; ☐ not done / unverified.

## 1. Release and Safety Controls

| Item                                                                                | Status | Evidence / Note                                                                                     |
| ----------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------- |
| Production `main` and production data untouched                                     | ☑      | No production deploy, no production DB writes; extra spend ₹0                                       |
| Branch isolated on `feat/chatmesh`, checkpoint commits, pushed feature branch only  | ☑      | B89–B92 `359b823`; outbox/0021 `cd6330a`; docs commit + push only `feat/chatmesh`                   |
| Rollback snapshot exists for NOVA staging                                           | ☑      | `/var/lib/chatmesh/rollback/pre-final-20261221T134100Z`                                             |
| No paid resources; only existing accounts/free quotas                               | ☑      | NOVA/Ably/Supabase/Cloudflare/Neon/R2 existing                                                      |
| No NOVA reboot or SSH/cloudflared/swap/ZRAM/MGLRU/memory changes                    | ☑      | Verified staging constraints respected                                                              |
| Dry-run deployment scripts preserve `/etc/chatmesh/chatmesh.env` and service config | ☑      | Targeted deploy scripts used                                                                        |
| Secrets never in git/docs/logs                                                      | ☑      | PASS — 457 tracked/new files, 34 env secret values checked, 0 hits; `.env.local`/`.secrets` ignored |

## 2. Code Correctness and Checks (B89–B92)

| Item                                                                | Status                   | Evidence / Note                                                                                                                                        |
| ------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| B89 outbox/retention fixes with migration 0018 and tests            | ☑                        | Committed in `359b823`; migration applied to staging; local tests pass                                                                                 |
| B90 control-plane/authority hardening with migration 0019 and tests | ☑                        | Committed; Worker B live fenced-only verification PASS                                                                                                 |
| B91 recovery-target policy with migration 0020 and tests            | ☑                        | `authority-hardening.test.ts` 2/2; default at most one required target; recovery modes no-row supported                                                |
| B92 second compatible staging control-plane Worker                  | ☑                        | Worker B version `99d06129-cc50-459b-b837-e9d73ef9d740`; observer/fenced-only; explicit fenced recovery verified; normal failover 409; stale epoch 409 |
| Typecheck / lint / build                                            | ☑                        | `npx tsc --noEmit` 0; `npx eslint .` 0; `npx next build` 0                                                                                             |
| Full unit/integration suite with loopback `TEST_DATABASE_URL`       | ☑ (38 files / 199 tests) | Clean `cwm_final_test` with 22 migrations; includes new `outbox-coalescing.test.ts` 5/5                                                                |
| Fresh migration rehearsal from empty DB through 0021                | ☑                        | Empty `cwm_migrate_final`: `applied:22, skipped:0`; `drizzle.__drizzle_migrations=22`; unique index present                                            |
| Replication/failure/concurrency/control-plane targeted tests        | ☑                        | Full suite 199/199; realtime targeted 19/19; outbox coalescing 5/5; replication/failover/authority tests pass                                          |
| B93 outbox hint coalescing + bounded retention with migration 0021  | ☑                        | Commit `cd6330a`; migration/API/outbox deployed to NOVA (22 migrations, pending 0); local tests 5/5                                                    |
| Outbox ESM bundle fix verified on staging                           | ☑                        | `chatmesh-outbox-worker=active`, `outbox-worker started` log                                                                                           |
| Backup checksum bug resolved (old bunched binary mismatch)          | ☑                        | Fixed bundle deployed; fresh backup restore-test 14/14 checksums PASS                                                                                  |
| Audit document updated and status separated                         | ☑                        | `docs/chatmesh/complete-bug-audit.md` B89–B92 + final verification summary                                                                             |

## 3. Data Safety and Recovery

| Item                                                                                                                   | Status | Evidence / Note                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Encrypted NOVA backup created, downloaded, checksummed                                                                 | ☑      | 565,623 B encrypted artifact; local restore-test PASS (9,096 rows, 16 tables, 14/14 checksums, audit preserved 403)                                  |
| Daily backup and checkpoint timers scheduled on NOVA                                                                   | ☑      | `chatmesh-backup-daily.timer`, `chatmesh-backup-checkpoint.timer`, `chatmesh-quota.timer` scheduled                                                  |
| NOVA-independent offsite restore drilled                                                                               | ☑      | Fresh fixture, encrypted backup to isolated offsite dir, source DB dropped, restored PASS (18 rows/13 tables/14 checksums), `.secrets/dr-final.json` |
| DR categories verified: messages, events, receipts, idempotency, tombstones, revocations, provider registry, placement | ☑      | All category checks true in DR drill                                                                                                                 |
| RPO/RTO measured and non-zero loss disclosed                                                                           | ☑      | RPO 22,466 ms, RTO 5,258 ms on fixture; **no zero-loss claim**                                                                                       |
| Production backup cadence and retention/rotation defined                                                               | ◐      | Implemented/local-tested; actual R2 growth unknown; old pre-fix backups require re-creation/verification                                             |
| Multi-node replication target, checkpoint/failover in live staging                                                     | ☐      | NOVA single-DB (`CHATMESH_APP_MESH` unset); scheduler deployed but idle; target lag unknown                                                          |
| Restore rehearsal on full production-size dataset                                                                      | ☐      | Only staging 9,096-row backup and small DR fixture restored                                                                                          |

## 4. Capacity and Quotas

| Item                                                                                                       | Status | Evidence / Note                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Distinct-user local load 50/100/200/500 with real message commits/reads/sync/receipts/inbox/offline replay | ☑      | 1,200/1,600/1,600/4,000 all OK, 0 429/5xx; p95 542/974/1,997/5,996 ms; capacity report                                                                                                                              |
| 60-minute soak completed and analyzed                                                                      | ☑      | 40,472 attempted; 40,422 OK; 50 HTTP 429 (auth_session); 0 5xx; p95 487 ms; 5,559 messages; 99.88% success; integrity 0 mismatches. Post-fix HTTP smoke: 750/750 OK, 0 429, pending +50 for 51 recipients (1 each)  |
| NOVA bounded smoke with auto-stop, memory/swap/temp checks                                                 | ☑      | 50 users 400/400 OK, 0 429/5xx, p95 2.72 s; avail min ~2.3 GiB; swap 0; 38–40 °C                                                                                                                                    |
| 100/250/500 DAU per-provider and per-DB capacity tables with reserve margins                               | ☑      | `final-capacity-report.md`; unknowns kept explicitly unknown                                                                                                                                                        |
| DatabaseMesh overhead separated from single-DB query counts                                                | ☑      | Estimated query envelope and measured capture-log overhead documented                                                                                                                                               |
| Provider exhaustion behavior documented                                                                    | ☑      | 429/realtime refusal/fallback/polling, admission stop on unknown/exhausted, outbox backoff                                                                                                                          |
| Quota snapshot unknowns recorded (not zero)                                                                | ☑      | 28/34 samples `used:null, unknown:true`                                                                                                                                                                             |
| Ably 93% alert root-caused                                                                                 | ☑      | Synthetic probe channel burst (1,316/1,305 opened; peak 878/868 vs 500 free; 1–2 connections, mean ~1.32); not user growth; channel hygiene required                                                                |
| Live Neon idle-suspend and compute usage under final code re-measured                                      | ☐      | Prior Phase 4C observed ~315 s suspend; cloud compute unknown in this pass                                                                                                                                          |
| Outbox retention/coalescing active in staging                                                              | ◐      | Code+0021 deployed to NOVA (pending 0 at precheck), local 5/5 tests: 2,000 offline msgs→1 hint, retries/outage/crash/supersede/retention; NOVA dispatch currently deferred by memory policy (`defer_optional_jobs`) |
| Cloud billing counters/actual monthly spend verified at ₹0                                                 | ◐      | Plan limits checked from pricing pages; billing usage unknown; no paid upgrades performed                                                                                                                           |

## 5. Realtime Verification

| Item                                                                    | Status | Evidence / Note                                                                                                                                         |
| ----------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Realtime unit/targeted tests                                            | ☑      | 19/19 PASS (connection manager 9, allocation 1, realtime 5, token 4)                                                                                    |
| Live Ably app1 and app2 minimal publish+deliver via scoped TokenRequest | ☑      | PASS 2,852 ms / 1,671 ms; low volume only                                                                                                               |
| Live Supabase primary Broadcast publish+subscribe                       | ☑      | PASS 1,111 ms                                                                                                                                           |
| Live Supabase project_3 private Broadcast + ES256 JWT                   | ☑      | PASS 1,269 ms; public Broadcast 403 by design                                                                                                           |
| Provider registry selection/failover live in staging                    | ◐      | NOVA aux admission true A/B/C epoch 4; local selection showed `polling:` because local DB has no provider_nodes; live browser switching unverified      |
| Ably 93% alert / channel usage under control                            | ◐      | Steady channels ~1–2 after probes; synthetic peak exceeded 500; use single scoped channels and monitor                                                  |
| NOVA gateway health and unchanged code hash                             | ☑      | Health OK, 0 connections/0 pending/maxConnections 750                                                                                                   |
| Full NOVA gateway live WebSocket revalidation                           | ☐      | Not rerun this pass; code hash unchanged from Phase 4B                                                                                                  |
| Cloudflare controllers A/B/C operational state recorded                 | ☑      | A standby epoch 3 lease inactive v6; B observer/fenced-only standby epoch 2 lease inactive v2; C undeployed 404; observer is **not** automatic failover |

## 6. Browser/Client E2E

| Item                                                                     | Status | Evidence / Note                                                                                                                |
| ------------------------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Reusable versioned browser E2E harness and deterministic fixtures        | ☑      | `scripts/chatmesh/browser-e2e.mjs`, `e2e-fixture.ts`; 21/21 PASS, rerun on rebuilt `cd6330a` server with fresh 22-migration DB |
| Auth, discover/match, inbox, conversation, text send, persistence        | ☑      | All PASS                                                                                                                       |
| Calls UI controls present/enabled                                        | ☑      | PASS; no real LiveKit room/media tested                                                                                        |
| Offline queue pending/recovery                                           | ☑      | PASS                                                                                                                           |
| Cross-tab sharing same conversation                                      | ☑      | PASS                                                                                                                           |
| Repeated SPA navigation / connection cleanup / no leak                   | ☑      | PASS                                                                                                                           |
| Session revocation redirect, account switch, logout, logged-out redirect | ☑      | PASS                                                                                                                           |
| Account deletion UI, deleted login denied, discover block, unmatch       | ☑      | PASS                                                                                                                           |
| Mobile viewport (Chromium 390×844)                                       | ☑      | Usable; emulation only                                                                                                         |
| Actual media upload                                                      | ☐      | Fixture photo render tested; upload flow not covered                                                                           |
| Live browser provider switching / leader election                        | ☐      | No local provider_nodes; logic covered by tests/adapters only                                                                  |
| Physical Android device                                                  | ☐      | Unavailable; emulation only                                                                                                    |

## 7. Open Gates Before Production Promotion

1. **Enable and verify multi-node DatabaseMesh on staging** (or a production-like staging isolation): replicate to the designated target, verify RPO/lag, target failover/fencing, checkpoint acknowledgement and retention pruning; current staging is single-DB so lag is unknown.
2. **Re-run capacity with real cloud providers**: measure Neon compute/idle-suspend and storage with pruned replication logs, plus R2 backup growth; resolve Ably channel-hygiene/peak limit and balance MAU across both apps; plan two Supabase projects or NOVA gateway for >200 concurrent connections.
3. **Protect NOVA**: laptop has 3.3 GiB RAM and cannot host production load; do not promote production traffic to NOVA. Keep it for bounded staging/backup recovery tests only, and resolve `laptop-ws-gateway` registry state `warning` if it must serve as a realtime node.
4. **Close E2E gaps**: actual media upload, live provider failover/leader election in browser, real calls/LiveKit media, and at least one physical mobile device check.
5. **Full checks and fresh migration rehearsal green** on final commit: done for `cd6330a` (tsc/eslint/build exit 0, 38 files/199 tests, 22 migrations). Keep final docs commit and audit updated.
6. **Production cutover plan**: verified pre-deploy backup with fixed binary, rollback runbook, backup cadence/retention including offsite R2, monitoring/alerts for quota unknowns and 429/5xx, and explicit acceptance of non-zero RPO (no zero-loss claim).
7. **Fix capacity blockers before 500 DAU heavy**: free Neon compute/storage is forecast to exhaust within the month even with pruning at 500 heavy; R2 10 GB account is shared with media; Cloudflare A+B share one 100k/day account quota. Keep NOVA as bounded staging/recovery only.
8. **Do not describe Cloudflare observer mode as failover**: both controllers reported standby with inactive lease at final snapshot; explicit signed fenced recovery is required, C is undeployed.
