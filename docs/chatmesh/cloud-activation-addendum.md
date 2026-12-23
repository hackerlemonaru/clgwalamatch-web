# ChatMesh Cloud Activation Addendum — 2026-12-23

This addendum records the cloud activation, backup, failover-operator, ComputeMesh phone
inspection and final validation work on `feat/chatmesh` starting from
`80241586fe695f05f350e09b1fc901bc40a27443`. It **supersedes** earlier statements in
`final-production-gate-report.md` about the R2 main daily prefix being stale, the cloud
path not being deployed, and the pre-existing capacity arithmetic. Production `main` and
production records were not modified; additional spend was ₹0; no SSH/password,
cloudflared, NOVA ZRAM/swap/memory-policy or reboot changes were made; the phone was not
rooted or bootloader-unlocked.

## 1. Task 1 — capacity forecast and generated reports

- Commit `bda567aa2e770f0dfcc5ca9b71baac1239dc0fef`.
- `lib/chatmesh/infra/capacity-forecast.ts` now models 1 GB/project and 20 GB/account
  storage, Poisson session-wake coverage with a 5-minute autosuspend tail, standby
  replication compute on its own project, separate safe-budget and hard-cap dates,
  per-node and two-node cluster budgets, and explicit Neon/Supabase/Ably/Cloudflare/
  R2/LiveKit quota scopes.
- Reports are generated directly from tested forecast output by
  `scripts/chatmesh/capacity-forecast.ts --update-docs`; the 7 forecast tests pass.
- Corrected key results:
  - 500 heavy writer: 120.00 CU-h/month, **hard-cap day 25.0**, safe-budget day 18.8;
    standby adds 120.62 CU-h/month on its own project; cluster 240.62 CU-h/month,
    **hard-cap day 24.9**, safe-budget day 18.7.
  - 500 heavy storage: 0.25 GB start + 0.8583 GB/month → 1.1083 GB at day 30;
    **1 GB hard cap reached day 26.2** (safe 0.75 GB day 17.5), not day 8.7.
  - 50 heavy writer: 114.78 CU-h/month, hard-cap day 26.1, safe-budget day 19.6;
    standby 115.41 CU-h/month.
- Forecast is still a planning estimate: billing-level cloud counters remain unknown.

## 2. Task 2 — mandatory database identity guard

- `lib/chatmesh/safety/database-identity.ts` classifies loopback, staging, production and
  unknown targets **before connecting** from the URL, the raw `.env.local` production
  `DATABASE_URL` reference, host/database markers, and `CHATMESH_ENVIRONMENT=production`.
  Unknown remote targets fail closed.
- Production mutation requires all four explicit variables:
  `CHATMESH_ALLOW_PRODUCTION_MUTATION=1`,
  `CHATMESH_PRODUCTION_AUTHORIZATION=I_AUTHORIZE_CHATMESH_PRODUCTION_MUTATION`,
  `CHATMESH_PRODUCTION_OPERATOR`, and `CHATMESH_PRODUCTION_OPERATION=<exact operation>`.
- Applied to admin/test scripts, `applyMigrationsToUrl`, `drizzle.config.ts`, and the
  `db:migrate`/`db:push` wrapper `scripts/chatmesh/db-migrate-guard.ts`.
- Real `.env.local` production `DATABASE_URL` blocked before connection by
  `db-migrate-guard` (exit 1, host `ep-proud-wind-bik9aehi-pooler...`; evidence
  `.secrets/db-guard-production-blocked.log`). Guard and forecast tests: 20/20 pass.
- Restore targets that do not exist yet validate the live server through the admin
  database and classify the target URL without connecting; source identity is validated
  live.

## 3. Task 3 — isolated cloud-only staging

### 3.1 Deployment

- Vercel project `chatmesh-staging-cloud` (`prj_CJ5e0DCEINgP656TmEXDIZlfaH7c`, Hobby,
  fluid, 60 s max duration, region `iad1`), deployment
  `dpl_9J9Gmunw9ejsFiSyCWVRwDrAfnbx`, alias **https://chatmesh-staging-cloud.vercel.app**
  (commit `3e6e377`).
- Isolated Neon control project `calm-lab-59015144`
  (`ep-green-mode-bikzw1we.c-5.ap-southeast-1.aws.neon.tech/neondb`), schema version 23,
  fingerprint `f8e87944ecd4dcd1`; A2 and A3B data nodes; NOVA/laptop and old production
  node rows disabled in the cloud registry only.
- Cloudflare Worker `chatmesh-cloud-scheduler` uploaded with `CHATMESH_TASK_SECRET`,
  `CRON_SECRET`, and cron `*/15 * * * *` (verified schedule API 200).
- `APP_ORIGIN` restored to the primary staging alias for the deployed build.

### 3.2 HTTP, realtime and chat acceptance

- `/api/healthz` 200 (1.1 s), `/api/readyz?probe=1` 200 with DB up (9.8 s cold), home
  200 HTML (11,657 bytes), tasks GET 200, unauthenticated tasks POST 401.
- Cloud task endpoint actions verified: outbox, quota, backup, freshness, realtime.
- Cloud-origin realtime self-test (new `realtime` task, run inside Vercel runtime, no
  NOVA): Ably app1 727 ms, Ably app2 299 ms, Supabase primary 2,515 ms, Supabase
  project_3 1,421 ms — all published and delivered; 200, 4.8 s total
  (`.secrets/cloud-realtime-task.json`).
- `scripts/chatmesh/cloud-acceptance.ts` against the cloud staging URL: **14/14 PASS**
  (`.secrets/cloud-acceptance.json`): auth sign-in for both users, bootstrap, inbox,
  message send, idempotent replay, sync, history, delivered/read receipts, receipts GET,
  edit, delete, unauthenticated media denial 404, foreign-prefix media denial 404.
- Mesh placement for the acceptance conversation (`conv-1f`): writer/canonical A2,
  replication streaming, message replicated to both A2 and A3B (1 each); 3 partition
  replication states, 3 A2 partitions targeting A3B; load messages split A2=8, A3B=4
  (`.secrets/cloud-placement-check.json`).
- Bounded cloud load (`scripts/chatmesh/final-load.ts --allow-staging=1`, 10 users,
  5 pairs, levels 4 and 10, 3 s per stage, 150 ms think): 10/10 auth sign-ins in 16.2 s;
  **stage 4: 32 attempted, 29 ok, 3 HTTP 5xx, p95 15.2 s; stage 10: 80 attempted, 60 ok,
  18 HTTP 5xx, 2 other failed, 0 HTTP 429, p95 12.8 s; outbox pending 0, duplicate
  client IDs 0, sequence gaps 0** (`.secrets/cloud-load.json`). The cloud staging burst
  is **not** passing: free-hosting cold starts/request duration produce multi-second
  latency and 5xx at 4–10 concurrent users; this is a release blocker for beta on this
  configuration.

### 3.3 Free-hosting constraints measured

- Vercel Hobby: 60 s function max; cold DB/API requests observed 9.8–18.2 s under load;
  concurrent 10-user bursts produced 23.75% failures (18/80 + 2 other) in stage 10.
- Neon free control/data nodes: cold connect latency seconds; multiple partitions
  (3) replicating to A3B; free compute/storage forecasts remain the binding limit in §6
  of the final capacity report.
- Cloudflare Worker cron replaces NOVA timers; outbox/freshness every 15 min, quota
  hourly, maintenance 03:15 UTC, encrypted daily backup 03:30 UTC. Manual task runs pass;
  the 05:00 UTC scheduled invocation ran without NOVA: cloud quota samples increased
  from 35 to 70 and latest `measured_at` is `2026-12-23T05:00:50.238Z`, matching the
  Worker quota task trigger.

## 4. Task 4 — offsite R2 backups and independent restore

- Root cause: the NOVA backup service writes `backups/chatmesh/laptop-staging`; the
  authoritative prefix `backups/chatmesh` had only an old 2026-12-20 4,605-byte object.
- Cloud backup task now writes the fresh authoritative main-prefix object
  `backups/chatmesh/daily/2026-12-23/cwm-daily-20261223T042323Z.cwm.enc`
  (**9,388 bytes**, 177 rows, 68 tables, 14 checksums, schema 23, source fingerprint
  `f8e87944ecd4dcd1`), taking 39.5 s inside the 60 s function limit.
- Freshness before: `stale_daily_backup:68.4h>26h; no_backup_runs_row`; after backup:
  200 ok; `backup_runs` cloud row marked ok/recoverable. Old 2026-12-20 object remains
  under daily retention (2 of 7 daily objects retained); retention pruning not yet run.
- Independent restore from the R2 **main** prefix into a fresh local database (NOVA not
  used) passed: **177 rows across 6 non-empty tables, 0 count mismatches, 14/14
  checksums OK**, deletion/revocation records preserved (`.secrets/cloud-restore.log`).
- Fixed a restore-test streaming bug that dropped the 4-byte CWM2 envelope magic after
  peeking.

## 5. Task 5 — reliable manual fenced failover operator

- Code: `lib/chatmesh/dbmesh/failover-operator.ts`, `scripts/chatmesh/failover-operator.ts`,
  tests `lib/chatmesh/dbmesh/failover-operator.test.ts` (7/7 pass).
- Features: canonical HMAC-SHA256 signed plans, plan expiry (10 min default) and
  recovery deadline (30 min default), failure detection, lag bounds, structured alerts
  (`stdout` + `.secrets/failover-alerts.jsonl` + optional webhook), preflight baseline
  and checkpoint verification before any fencing mutation, and signed rollback for a
  failed pre-cutover claim.
- Live cloud staging drill on `conv-1f`:
  1. Initial execute without a verified baseline was refused by the fenced primitive
     (`verify_baseline: baseline_snapshot_missing_or_unverified`), which fenced the
     source and left the placement in `rollback/failed`. That exposed a missing preflight
     in the operator wrapper. **Partial commit before the fix:** the operator wrapper
     added a preflight baseline/checkpoint check, and signed rollback eligibility for
     failed pre-cutover claims.
  2. Signed rollback of that failed claim succeeded: writer restored to A2 at epoch 4,
     `migration_state=steady`, `replication_state=caught_up`.
  3. Established a verified baseline on A3B (14 rows, 13 checksums, max change 1413).
  4. Signed plan epoch 4 executed successfully: writer moved to A3B epoch 5,
     `sourceFenced=true`, `baselineVerified=true`, rpoBoundMs=63,729 ms, transfer
     `55250d7e-ee5f-4177-bc34-d2f30dc2cc1b`, alerts emitted.
  5. Rollback on a **completed** failover was corrected after an initial attempt showed
     `rollbackTransfer` cannot revert a completed failover (it resumed the current
     writer A3B at epoch 7). `rollbackEligibility` now rejects completed failovers and
     requires a fresh signed reverse plan.
  6. Signed reverse plan (failback) A3B→A2 after establishing a fresh baseline on A2
     (14 rows, 13 checksums) executed successfully: writer restored to A2 epoch 8,
     `migration_state=steady`, `replication_state=verified`, `sourceFenced=true`,
     `baselineVerified=true`, rpoBoundMs=59,347 ms, transfer
     `3419b1e4-b7e5-438b-a67c-95497a89cc4d`.
- No automatic promotion was added; automatic promotion remains gated on proving
  old-writer fencing and split-brain safety.

## 6. Task 6 — NOVA ComputeMesh phone preparation (read-only inspection + benchmarks)

Owner USB debugging authorization was granted; ADB reported device `6086625f` as
`device` (model `24066PC95I`, product `breeze_p_in`, device `breeze`).

| Property                                    | Measured                                                                                                                                                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Model / manufacturer                        | Xiaomi POCO `24066PC95I` (POCO M6 5G class), `breeze`                                                                                                                                                                                |
| Chipset / SoC                               | Qualcomm `SM4450` (QTI), board `parrot`                                                                                                                                                                                              |
| CPU architecture                            | `arm64-v8a` (abilist `arm64-v8a,armeabi-v7a,armeabi`); kernel 5.10.226 aarch64                                                                                                                                                       |
| Android                                     | 15 (SDK 35), build `AQ3A.240912.001` / `OS2.0.203.0.VNUINXM`                                                                                                                                                                         |
| Memory                                      | 5,531,208 kB total (~5.27 GiB visible; 6 GB marketed), ~2.05 GB available                                                                                                                                                            |
| Storage                                     | 104 GB total, 71 GB used, **33 GB available** (69% used)                                                                                                                                                                             |
| Battery                                     | 100%, AC powered, Li-poly, 31.0 °C, health good                                                                                                                                                                                      |
| Thermal                                     | Thermal status 0 (none), Thermal HAL 2.0 connected, cooling devices present                                                                                                                                                          |
| USB                                         | Configured UFP/device, sink power, data_role=device, modes `dual, audio_acc`, USB HAL 12; ADB features include `sendrecv_v2`, zstd/lz4/brotli                                                                                        |
| AOA                                         | `android.hardware.usb.accessory` and `android.hardware.usb.host` present; `dual` port mode                                                                                                                                           |
| USB benchmark (32 MB random, hash verified) | push 1.21 s (~26.4 MB/s; adb 29.2 MB/s), pull 1.20 s (~26.7 MB/s; adb 36.6 MB/s), sha256 match true                                                                                                                                  |
| Wi-Fi                                       | Connected via `wlan2` 10.134.195.25/24 (PC Wi-Fi 10.134.195.98); PC→phone ping average 3 ms; phone→PC 32 MB download 7.96 s (~4.0 MB/s); phone→PC ICMP/TCP blocked by Windows firewall, upload direction not reliable with toybox nc |

The phone remains a replaceable auxiliary node candidate only. It is **not** an
authoritative database, not a mandatory chat dependency, and was not rooted or
bootloader-unlocked. No ComputeMesh service was registered on the phone; the prior
NOVA ComputeMesh implementation requirements document was not present in the repo or
this chat history, so final phone-node integration remains pending those requirements
and a human-approved deployment step. Read-only inspection evidence:
`.secrets/phone-inspection.txt`; USB benchmark `.secrets/usb-bench-random.log`; Wi-Fi
benchmark `.secrets/wifi-bench.log`.

## 7. Task 7 — final user-facing validation status

- **Physical Android browser:** POCO Chrome opened
  `https://chatmesh-staging-cloud.vercel.app` and rendered the landing page
  (`18+ · COLLEGE STUDENTS ONLY`, “Your campus is one swipe away”, “Create my profile”);
  screenshot `.secrets/phone-browser.png`. Full authenticated physical-app flow not run.
- **Cloud-only chat regression:** 14/14 HTTP acceptance checks pass (§3.2).
- **Bounded cloud load:** executed; **failed SLO** at 4–10 concurrent users (5xx and
  multi-second latency, §3.2).
- **Authorized Google OAuth consent/callback:** not completed; needs an owner-approved
  interactive Google account and staging callback URI authorization.
- **Actual microphone/camera call:** not completed; requires physical-device media
  permissions and two-party call interaction on LiveKit; only page load was verified
  on the phone, and `physicalDeviceTested=false` for media remains.
- **Cloud browser realtime 21/21:** not rerun against the cloud staging alias; the
  earlier 21/21 browser evidence was on the NOVA staging path. Cloud HTTP + cloud-origin
  provider roundtrips pass, but full browser acceptance on the cloud host remains open.
- **Final full regression suite:** `pnpm exec vitest run --testTimeout=120000` on a
  memory-backed local PostgreSQL (`.secrets/final-vitest-fast.log`) passed **229/233 tests
  across 42/44 files**. The 4 failures are existing timing/environment tests, not
  changed-area regressions: `failover.test.ts` 2 tests (800 ms bounded-lease timing +
  cascade) pass **6/6 isolated** on the same fast DB; `outbox-coalescing.test.ts`
  2 tests (the 2000-message coalescing case exceeds its hardcoded 45 s timeout on this
  local Docker PostgreSQL and cascades into the next assertion). `chat.test.ts`
  205-event replay passes with the extended timeout. Changed-area tests: forecast 7/7,
  database guard 7/7, failover operator 7/7; typecheck exit 0. No test assertion was
  weakened.

## 8. Remaining blockers and release verdict

1. **Cloud staging burst stability (High):** 10-user load produced 18/80 HTTP 5xx + 2
   other failures at 4–10 concurrency; stage 4 produced 3/32 5xx. Do not open beta until
   the failure cause is fixed or the hosting/envelope is changed and the bounded load
   passes.
2. **Cloud browser acceptance (High):** run the 21/21 browser realtime regression
   against the Vercel staging URL (no NOVA in path) after the load fix; not yet done.
3. **Google OAuth consent/callback (High):** interactive authorized callback not done.
4. **Real mic/camera call (High):** physical-device two-party media test not done.
5. **ComputeMesh phone integration (Medium):** hardware/benchmarks ready; prior
   implementation requirements and phone-node service deployment not available/applied;
   keep phone auxiliary only.
6. **Cloudflare Worker scheduled run observation:** confirmed at 05:00 UTC (quota samples
   35→70, latest `2026-12-23T05:00:50.238Z`).
7. **Forecast/free-capacity limits:** 250/500 heavy still exceed free Neon capacity;
   billing counters unknown; NOVA remains excluded as sole authority/backup.
8. **Retention:** old stale 2026-12-20 main-prefix object still present until retention
   cycles; latest main-prefix object is fresh and restore-verified.

**Release verdict (honest):**

- **Cloud-only staging deployment:** **PASS for HTTP acceptance/backup/restore/realtime
  provider roundtrips; FAIL for bounded burst load and unrestricted beta readiness.**
- **Closed beta:** **NO-GO on this cloud staging configuration until blockers 1–4 are
  closed and browser acceptance passes on the cloud host.**
- **Production:** **NO-GO.** Production was not touched; cloud staging is not production,
  and the remaining load/auth/media/phone/retention gaps must close under an approved
  production cutover.
