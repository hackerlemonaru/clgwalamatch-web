# ChatMesh Cloud Performance Recovery (sin1) — Evidence and Verdicts

Date: 2026-12-23
Branch: `feat/chatmesh`
Latest deployed commit: `f649e37683ca9e25a25ac7dbbf8cf65aa4e6b36b`
Staging app: `https://chatmesh-staging-cloud.vercel.app` (Vercel project `chatmesh-staging-cloud`, team `team_rJxJRH1D9kEUOpz08ErUTAFw`)
Deployments: `dpl_DFRkQgxVBdt7vvRFL8NC5prLCBNj` (READY, sin1, alias assigned; f649e37) — earlier this session `dpl_Am6K9...` (73eca9d), `dpl_B52pt...` (3d92e57).
Scope: staging only. Production `main`, production data, production deployments, NOVA host, SSH/cloudflared, ZRAM/swap and phone security settings were not changed. Extra spend: ₹0.

## 1. Baseline vs recovered measurements

### 1.1 Region and edge observation

- Deployment config has `functionDefaultRegions: ["sin1"]`, `resourceConfig.fluid: true`, `functionDefaultTimeout: 60`. Actual function region verified by authenticated diagnostics: `functionRegion: "sin1"`; Vercel edge observed from this client as `bom1`, e.g. `X-Vercel-Id: bom1::sin1::...`.
- `iad1` baseline from earlier in this task: clean `healthz`/`tasks` 0.45–1.7 s, `readyz?probe=1` returned 503 before first staging backup existed, and cloud load had 18/80 5xx with p95 12.8 s at 10 users (earlier stage 4: 3/32 5xx, p95 15.2 s; `.secrets/cloud-load.json`, `.secrets/cloud-load.log`, `.secrets/cloud-perf-baseline.log`).
- `bom1` as a _deployment region_ was not benchmarked (only the client edge region is bom1 while functions run in sin1); no separate bom1 Vercel deployment was made.

### 1.2 Endpoint latency on sin1 (latest deployment, `.secrets/ep-h.txt`, `.secrets/rzf-b.json`)

| Endpoint                                     | Result on sin1                                                                                             |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET /api/healthz`                           | 200; 0.37–0.99 s (3 samples; edge `bom1::sin1`)                                                            |
| `GET /api/readyz?probe=1`                    | 200; 0.37–1.31 s; warm sample total 0.646 s, `dbMs` 1.99 ms, `pendingDeletionsMs` 120.26 ms, region `sin1` |
| `GET /api/chatmesh/tasks`                    | 200; 0.38–0.42 s                                                                                           |
| `POST /api/chatmesh/inbox` (unauthenticated) | 401; 0.42–0.73 s                                                                                           |
| `POST /api/chatmesh/tasks` diagnostics       | 200; 1.52 s wall / 338 ms server; region sin1                                                              |

Earlier cold first probe on sin1 was 1.53 s with `pendingDeletionsMs` 1436 ms; subsequent warm probes were 0.45–0.63 s. The diagnostics lock-wait probe was previously hanging and returning 504 after 60 s; root cause was `postgres.js` `reserve()` not initiating the first connection on an empty pool. Fixed in `3d92e57` (`db-probe.ts`): first app-pool query measures cold connect+query; subsequent `reserve()` calls separate warm pool wait and SQL. Result on sin1 (`f649e37` successor, `.secrets/cloud-diagnostics-sin1-3.json`):

| Probe                                                                      | sin1 value                                                    |
| -------------------------------------------------------------------------- | ------------------------------------------------------------- |
| cold fresh connection + auth + query                                       | 30.58 ms (server addr `169.254.254.254/32`, PostgreSQL 17.12) |
| app pool cold query (connect + SQL)                                        | 23.90 ms                                                      |
| warm pool acquire #1 / #2                                                  | 0.16 ms / 0.05 ms                                             |
| warm SQL exec #1 / #2                                                      | 1.44 ms / 1.36 ms                                             |
| lock-wait probe (held transaction; second connection `lock_timeout=150ms`) | 153.21 ms, timed out as expected                              |
| query metrics                                                              | 6 queries, 0 errors                                           |

No artificial DB keep-alive was added; diagnostics run only from authenticated tasks and probe row `pendingDeletions` came from the normal request path.

### 1.3 Background tasks (sin1, latest deployment)

| Task          | Result                                                                                                                                              | Evidence                                 |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `diagnostics` | 200, ok, 338 ms server / 1.52 s wall                                                                                                                | `.secrets/cloud-diagnostics-sin1-3.json` |
| `backup`      | 200, ok; server 1.666 s, wall 2.934 s; control 456 rows / 69 tables + node artifact 2071 rows; cluster `complete:true`, `nodeCount:1`               | `.secrets/cloud-backup-task-2.json`      |
| `freshness`   | 200, ok, 924 ms; latest control key `.../daily/2026-12-23/cwm-daily-20261223T064459Z.cwm.enc`, age 0.2 h, backup run status ok/recoverable/complete | `.secrets/cloud-freshness-sin1-3.json`   |
| `quota`       | 200, ok, 817 ms; recorded 35 samples across 16 nodes                                                                                                | `.secrets/cloud-quota-task-2.json`       |
| `realtime`    | 200, ok, 2065 ms; Ably app1 274 ms, Ably app2 250 ms, Supabase primary 2016 ms, Supabase project_3 757 ms                                           | `.secrets/cloud-realtime-task-2.json`    |

Freshness initially returned 503 `r2_object_newer_than_backup_runs_row` because the latest-key scan included cluster node artifacts under `daily/<day>/nodes/` (which have no own `backup_runs` row). Fixed in `f649e37`: node artifacts are excluded from the authoritative control-artifact comparison. Re-run returned 200 ok.

### 1.4 Backup (B98) and cluster restore (B94)

- 39.5 s / 177-row backup bottleneck replaced with one repeatable-read snapshot for presence/checksums/schema/watermarks, node artifacts under `${prefix}/daily/<day>/nodes/`, control artifact carrying cluster metadata, and partial/resume semantics (2 h).
- Cloud staging backup measured **2.74 s** total in the first run and **1.666 s server / 2.934 s wall** in the latest run (vs 39.5 s baseline). Encrypted artifacts remain encrypted (AES-256-GCM streaming) with integrity checksums; nothing was disabled.
- Latest cluster: control key `backups/chatmesh/cloud-staging/daily/2026-12-23/cwm-daily-20261223T064459Z.cwm.enc` (sha256 `fe871374...`), node `neon-chatmesh-a2` artifact `.../nodes/neon-chatmesh-a2-20261223T064459Z.cwm.enc`, 2071 rows, fingerprint `096f812fa93ca1f7`; cluster complete true, nodeCount 1, 6 placement writer epochs recorded.
- Independent cross-node restore without NOVA (`scripts/chatmesh/cluster-restore.ts`, target local Docker PostgreSQL): **PASS, failures=0** — control 450 rows restored; 1 authoritative node artifact restored (2071 rows); 6 placements cross-checked; checksums/counts/integrity/preserved metadata all true. Evidence: `.secrets/cluster-restore.json`, `.secrets/cluster-restore.log`.

### 1.5 B93 outbox coordination and B95/B96/B97

- **B93:** in-process single-flight plus DB `outbox_dispatch_leases` row with 45 s TTL, bounded concurrency in `dispatchOutboxInternal`, coalescing and durable row leases; explicit `publishers` tests bypass coordination. `dispatch-coordination.test.ts` 2/2 PASS against local PG.
- **B95:** separate namespaces `backups/chatmesh/prod`, `backups/chatmesh/cloud-staging`, `backups/chatmesh/nova-staging`; source identity bound to destination; staging retention cannot delete production/unrelated artifacts. `namespace.test.ts` 3/3 PASS.
- **B96:** load harness client IDs are `load-${runId}-${stageTag}-${user}-${seq}` (unique per stage/run/user/sequence); only explicit offline replay reuses the same ID. Staged cloud load ran at stages 2 and 5; each run had a distinct RUN_ID.
- **B97:** queried actual placements/writer nodes, node-local writer fences, target `replication_target_checkpoints`, acknowledged messages, sequence continuity, receipt events, inbox projections and replica integrity. Result (`distributed-integrity-sin1.json`): 6/6 conversations passed writer integrity and sequence checks; 4 replica checks; **1 failure**: `conv-1f` placement writer `neon-chatmesh-a2` epoch 8 has target `neon-chatmesh-a3b` checkpoint `source_epoch=4 < 8` (`replication_checkpoint_stale_epoch:4<8`). A3B holds a matching conversation copy (1 message / 5 events / last sequence 5) but its checkpoint is stale and A2 has no post-promotion `replication_changes` rows for conv-1f. This is an open integrity metadata finding; failover verification rejects a checkpoint with `source_epoch < ownership_epoch`, so conv-1f must not be promoted to A3B until refreshed/repaired.

## 2. Cloud load stages (safety-gated)

Harness: `scripts/chatmesh/final-load.ts` against real staging app and staging control DB with `--allow-staging=1`. Safety stop: any 5xx, any other failure, p95 > 5000 ms, or success ratio < 95%. Each level starts from a fresh fixture (unique users/pairs); for odd concurrency levels, the harness requires an even fixture count (5 concurrent workers used 6 fixture users / 3 pairs — a harness limitation to fix later).

| Stage    | Result                                           | p50 / p95 / p99                       | msg/s | 5xx                         | 429 | Other |
| -------- | ------------------------------------------------ | ------------------------------------- | ----- | --------------------------- | --- | ----- |
| 2 users  | PASS — earlier debug 58/58; staged run 72/72     | 262 ms / 458 ms / 1265 ms             | 0.73  | 0                           | 0   | 0     |
| 5 users  | **SAFETY STOP** — 180 attempted, 179 OK (99.44%) | 263 ms / 389 ms / 586 ms (max 688 ms) | 1.97  | **1** (inbox feature: 1/25) | 0   | 0     |
| 10 users | Not run (stopped at 5)                           | —                                     | —     | —                           | —   | —     |
| 25 users | Not run                                          | —                                     | —     | —                           | —   | —     |
| 50 users | Not run                                          | —                                     | —     | —                           | —   | —     |

Evidence: `.secrets/cloud-load-staged.json`, `.secrets/cloud-load-staged.log`, `.secrets/cloud-load-stage-5.json`; earlier debug `.secrets/cloud-load-debug2.json`.

Interpretation: sin1 fixed the 10-user p95 >12 s / 18 5xx baseline at low load (2 users clean, ~0.4–0.46 s p95), and 5 users p95 stayed <0.4 s, but **one unexplained inbox 5xx occurred at 5 users**, so the burst-stability target ("zero unexplained 5xx") is **not met** and higher cloud stages (10/25/50) were correctly stopped. Vercel runtime logs could not be retrieved: `VERCEL_GET_DEPLOYMENT_LOGS2` timed out (`HTTPSConnectionPool api.vercel.com ... Read timed out`) and no `vercel` CLI/auth token exists to fetch 5xx logs by another route. The 5xx is therefore reported as unexplained, not attributed to environment.

Local synthetic stages 100/200/500 were not run because lower cloud stages did not pass; 1 h / 6 h / 24 h soaks were not run.

## 3. ComputeMesh benchmark status affecting modes C/D/E

- Physical phone APK is built (`computemesh/android/app/build/outputs/apk/debug/app-debug.apk`, 3,800,685 bytes, sha256 `c0da55fec7702b244f3c84ddb11c73c44110adcc0ce54879e8abd29768287ecf`) and registered in cloud staging as auxiliary compute node `poco-m6-5g-01` (`e528c624-3199-4898-89e4-65da00e4db2a`, role `compute`, state healthy).
- Actual POCO install is blocked by MIUI `INSTALL_FAILED_USER_RESTRICTED` (Install via USB off) and ADB input is blocked (`persist.security.adbinput=0`); no root/bypass used. Therefore mode D/E performance with the physical phone was **not** measured. Mode C (NOVA) was not redeployed or remeasured on the host; NOVA host changes were prohibited.
- Daemon/protocol/scheduler were exercised end-to-end with a synthetic protocol peer over loopback (all 10 workload types, idempotency, cancel, 2-worker cap, pause/drain, disconnect/reconnect, bad-token rejection; 33 tasks executed). See `nova-computemesh-benchmark.md`.

## 4. Automated checks on this pass

- `pnpm exec tsc --noEmit`: PASS (exit 0, `.secrets/typecheck-14.log`).
- Focused non-DB tests: protocol 3/3, scheduler 4/4, namespace 3/3 PASS (`.secrets/focused-tests.log`).
- Focused PG tests with `TEST_DATABASE_URL=postgres://cwm:cwm@127.0.0.1:56433/cwm_test`: registry 5/5, dispatch-coordination 2/2 PASS (`.secrets/focused-pg-tests.log`).
- Full Vitest on local Docker PostgreSQL (`cwm_test`, 49 files / 248 tests): **242 passed, 6 failed (3 files)** (`.secrets/full-vitest.log`):
  - `chat.test.ts`: 1 timing timeout at 5000 ms in 205-event replay (passed previously with `--testTimeout=120000`).
  - `outbox-coalescing.test.ts`: 3 failures in the full run. Isolated on a fresh migrated DB: test 2 (`coalesces during provider outage`) PASS 7.08 s and test 3 (`supersedes an older failing hint`) PASS 0.33 s; test 1 has a hard-coded 45 s timeout and still times out on Docker PG after 2000 sequential message appends, and its leftover pending hint cascaded into test 2/3 in shared `cwm_test`. This is a test-speed/isolation issue, not reproduced as a product failure when isolated on a clean DB.
  - `failover.test.ts`: 2 failures in full run; isolated 4/6 PASS (`.secrets/isolated-failover.log`). Test 5 (`unreachable source failover...`) fails with `chatmesh_writer_authority_expired` because its `originalLeaseExpiry` expires before the "during lease" write under Docker PG timing; that failure leaves `CHATMESH_DB_NODE_1_URL=postgres://...:1/...` set and cascades into test 6 `ECONNREFUSED 127.0.0.1:1`. Product fencing behaved as designed (expired authority was rejected); test timing/cleanup needs hardening.
- Vercel 5xx runtime logs: not retrievable (integration timeout, no CLI/token) — open.

## 5. Verdicts

- **Cloud staging performance (sin1):** partial recovery. Diagnostics works (338 ms), cold/warm DB is fast (24–31 ms cold connect, ~1.4 ms warm SQL, <1 ms pool wait), backup is 1.7–2.9 s vs 39.5 s, freshness/quota/realtime tasks pass, cluster restore passes with 0 failures. **Burst stability is not proven:** 1 unexplained inbox 5xx at 5 users; 10/25/50 and soaks not run.
- **Distributed DB integrity (B97):** **1 open finding** — stale conv-1f target checkpoint epoch 4 < writer epoch 8 on A3B. Not clean.
- **Closed beta:** **NO-GO** until cloud 5/10/25/50 stages pass with zero unexplained 5xx, Vercel runtime logs are accessible (or 5xx reproduced/fixed), B97 conv-1f checkpoint is repaired/verified, cloud browser 21/21 + owner-assisted OAuth + physical mic/camera call are completed, and the physical POCO install is owner-completed.
- **Production:** **NO-GO** (no production changes, no automatic DB failover, free-tier capacity, and the open items above).
- **ComputeMesh auxiliary node:** source/APK/daemon/protocol/scheduler/registry ready for owner-assisted bring-up; physical phone compute capacity remains unverified and must not be counted as available.
