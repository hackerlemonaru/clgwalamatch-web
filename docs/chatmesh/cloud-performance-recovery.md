# ChatMesh Cloud Performance Recovery (sin1) — Evidence and Verdicts

> **2026-12-23 Phase 5 update:** `docs/chatmesh/phase5-report.md` supersedes the load/browser status in this
> document. Phase 5 fixed mesh outbox session counting and partition filtering plus the 15-minute quota
> scheduler; cloud browser realtime passed 17/17 cloud-applicable steps (4 documented skips). The 50-user
> staged load on deployment `b247a06` failed with 463 HTTP 5xx (safety stop; 100/200/500 not run), so the
> 60-minute application soak is not done and closed beta remains NO-GO. The production-target staging alias
> moved from `2022fd9` to `b247a06` (`dpl_Ca28Ji9CySpSFC72L5FUUN96wuJq`).

Date: 2026-12-23
Branch: `feat/chatmesh`
Latest deployed commit: `2022fd9d15952ff9f12f076d60104934972ccd65`
Staging app: `https://chatmesh-staging-cloud.vercel.app` (Vercel project `chatmesh-staging-cloud`, team `team_rJxJRH1D9kEUOpz08ErUTAFw`)
Deployments: `dpl_H3rKJqhnKBUy3iMxsaGAKzgKcgp8` (READY, sin1, production target on the staging project, alias assigned; 2022fd9). Previous this session: `dpl_ECPXzGAFHwaZyRyD6hkEUiaN2EC2` (4d0ef52), `dpl_CuJmeQeoEgD9xN4JW4335ctpwUGD` (b472572), `dpl_4yYoxiXcKx48qM6zaWGHYwwPrdrH` (68fb4ab), `dpl_DFRkQgxVBdt7vvRFL8NC5prLCBNj` (f649e37). Earlier target=staging preview deployments were NOT public and did not update the main staging alias; production-target deployments on this staging-only project carry `CHATMESH_ENVIRONMENT=staging` and the staging database.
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

## 6. Final stability pass and measured results (2026-12-23, commit `2022fd9`)

This section supersedes the cloud load and B97 verdicts in sections 2 and 5. Earlier load runs were against the old `f649e37` alias until the staging project's production-target deployment was refreshed; they did not include request tracing. All measurements below are from `dpl_H3rKJqhnKBUy3iMxsaGAKzgKcgp8` (commit `2022fd9`) against `https://chatmesh-staging-cloud.vercel.app`.

### 6.1 Request tracing and 5xx root cause

- Added AsyncLocalStorage request tracing (`lib/chatmesh/observability/request-trace.ts`): request id, endpoint, auth timing, placement timing/count, db node, pool wait vs SQL execution, query count/timing, lock wait, sanitized SQL error class, status/error code, background dispatch contention/time; no credentials, cookies, message bodies or private media. Inbox returns `x-request-id` on success and sanitized JSON errors; `request_trace` emits one content-free structured line per request. Postgres.js clients use a wrapped `unsafe()` plus debug hook to separate pool wait from SQL execution.
- The 5xx failures were reproduced and classified with a temporary staging-only error detail (removed before the final commit): first-use conversation provisioning raced across concurrent serverless invocations. Two concurrent requests for a new match both called `setFenceEpoch(epoch=1)`; the loser received `chatmesh_epoch_not_advanced: active=1 requested=1`, wrapped as `Writer node unreachable while checking fence`. Concurrent calls also rotated the control fencing token because the CAS retry did not reuse a fresh placement's existing valid token.
- Fixes: `prepareWriterAuthority` reuses an existing valid token/lease after CAS retry; `ensureFence` treats a concurrent same-epoch initialization as success only when the re-read fence row matches the placement epoch; first-use placement creation now starts strictly above any existing writer fence on the chosen node; inbox mesh errors return HTTP 503 with a sanitized code instead of escaping as an empty 500.
- Staging fence repair: an audit found stale `writer_fences` rows from earlier operator drills ahead of recreated epoch-1 placements. Existing control placements were raised monotonically above all observed node fences with version/steady/writer CAS (conv-1a 1→3, conv-6f 1→4, conv-fd 1→4); the writer fences were then advanced to the same epoch with a fresh control token, bounded lease and stored proof. No fence was lowered. Proof: `.secrets/fence-audit.json`, `.secrets/poison-partitions.json`, `.secrets/staging-fence-repair.json`, `.secrets/staging-writer-fence-reconcile.json`.
- Vercel runtime log retrieval via the connected integration still times out (`VERCEL_GET_DEPLOYMENT_LOGS2` read timeout), so raw server `request_trace` lines remain an open observability gap; the error classes were proven through the staging response diagnostic and the fixes are verified by clean load and integrity runs.

### 6.2 Safety-gated cloud load stages (final)

Harness: `scripts/chatmesh/final-load.ts` with `--allow-staging=1`; safety stop on any 5xx, any other failure, p95 > 5000 ms or success ratio < 95%. Each level starts from fresh fixture users/pairs. All five stages passed with zero 5xx, zero 429 and zero other failures; total 1,422/1,422 operations.

| Stage    | Attempted / OK | p50 / p95 / p99       | msg/s | 5xx | 429 | Other |
| -------- | -------------- | --------------------- | ----- | --- | --- | ----- |
| 2 users  | 51 / 51        | 365 / 739 / 1256 ms   | 0.50  | 0   | 0   | 0     |
| 5 users  | 145 / 145      | 314 / 519 / 616 ms    | 1.62  | 0   | 0   | 0     |
| 10 users | 290 / 290      | 320 / 503 / 671 ms    | 3.05  | 0   | 0   | 0     |
| 25 users | 375 / 375      | 718 / 1369 / 1550 ms  | 3.44  | 0   | 0   | 0     |
| 50 users | 561 / 561      | 1052 / 2193 / 3210 ms | 2.27  | 0   | 0   | 0     |

Queue growth (outbox pending before→after) was 0 for every stage. Evidence: `.secrets/cloud-load-staged.json`, `.secrets/cloud-load-stage-{2,5,10,25,50}.json`, `.secrets/cloud-load-staged-final.log`; safety threshold was not tripped (`stopped:false`). These runs do not replace 1 h / 6 h / 24 h soaks, which were not run.

### 6.3 Authoritative-node and replication verification

- B97 `conv-1f` repair: fresh verified reverse baseline A2→A3B at writer epoch 8 using `establishReplicationBaseline` (transfer `b70cea99-b7d9-4092-948f-b172903a1927`, 14 rows, 13 checksums, maxChangeId 0; `.secrets/cloud-baseline-repair.out`). Target checkpoint now records `source_epoch=8`; the old control mirror row still shows epoch 4 but no manual checkpoint metadata was advanced.
- Distributed integrity after repair and final load + multi-writer fixture (`.secrets/distributed-integrity-repaired.json`, `.secrets/cloud-integrity-final-2.log`): **ok=true, 122 placements, 2 nodes, 166 conversations checked, 154 replica checks, 0 failures**. Checked placements, writer fences, acknowledged messages, sequences, receipt events, inbox projections and replica integrity. Writer fences match placement epochs (only non-writer replicas retain lower fences).
- Local cross-process race test (`.secrets/inbox-race-multi.mjs`): 4 rounds × 10 concurrent worker processes against fresh cloud staging conversations, 40/40 OK after the fix.

### 6.4 Multi-writer cluster backup and independent restore

Created one real fixture conversation on the second active writer (`neon-chatmesh-a3b`, placement `conv-28`, epoch 1, 1 message) so the cluster has two active writer nodes, then ran a cloud staging backup and independent local restore:

- Backup (`.secrets/cloud-backup-multiwriter.json`): ok, 4.42 s server / 5.87 s wall, control 4,727 rows / 69 tables, cluster `nodeCount: 2`, `neon-chatmesh-a2` 20,361 rows (121 writer epochs) + `neon-chatmesh-a3b` 5,510 rows (1 writer epoch), 122 placements, encrypted AES-256-GCM artifacts with sha256 recorded.
- Independent restore without NOVA (`.secrets/cluster-restore-multiwriter.json`, `.secrets/cluster-restore-multiwriter.log`): **ok, failures=0** — control 4,727 rows, 2 node artifacts restored (20,361 + 5,510 rows), 122 placements cross-checked, checksums/counts/integrity true for both nodes.

### 6.5 ComputeMesh B99–B106 and NOVA status

- B99 admission evaluator + Android/Core telemetry status: code and unit tests pass; with the real phone link, fresh physical telemetry (`24066PC95I`, Android 15, battery 33 °C, 2,133 MiB available) plus verified `quota-math` completed the cloud staging admission: node `e528c624-3199-4898-89e4-65da00e4db2a` (`poco-m6-5g-01`) moved quarantined→**healthy** at `2026-12-23T09:25:41.081Z` (`.secrets/computemesh-registry-admitted.json`, `.secrets/computemesh-status.json`).
- B100 offload client/integrations (authenticated loopback tasks, checksum/compression, image resize, encrypted recovery store) compiled and exercised on the physical phone; offload remains disabled by default and no measured offload speedup/benefit exists yet.
- B101 isolated NOVA companion install: private Node 24.19.0 runtime `/opt/chatmesh/computemesh/runtime/bin/node` (NOVA system Node stays v20.19.2), directories `/etc/chatmesh-computemesh`, `/run/chatmesh-computemesh`, `/var/lib/chatmesh/computemesh`, `/opt/chatmesh/computemesh`; `chatmesh-computemesh.service` enabled and **active** with token file owner `chatmesh:chatmesh` mode `0600`; phone target `10.134.195.25:47800` over the shared private Wi-Fi network; existing NOVA services/timers were not changed.
- B102–B104: daemon TaskStore encrypts sensitive payloads/results at rest with token-derived AES-256-GCM, bounded retention/count/bytes, redaction on no-secret; Android strips sensitive keys and re-executes redacted results; image dimensions/bytes checked before decode with sampling, OOM handling and guaranteed recycle. Android debug APK rebuilt after the protocol fix: 3,952,537 bytes, sha256 `1af744858118f2ce6119ae42352bb8aa1f983081d3da0768003ef5953ffe8754`.
- **Protocol bug found and fixed on real hardware:** the Kotlin app sealed payloads as 2 parts (`iv.ciphertext`) while Node protocol v1 expects 3 (`iv.ciphertext.tag`); the first live handshake failed with 306 phone auth rejections. Fixed in `Protocol.kt` (split JCE tag / join on open), rebuilt APK, and the live handshake then completed with `authFailures: 0`; commit `5ddf137`.
- **Physical phone verified over Wi-Fi TCP:** owner installed the debug APK manually and started the foreground `connectedDevice` service. 11 real workloads completed (`backup-checksum` SHA-256 matched, `backup-compress` 127,200→449 bytes, `backup-encrypt` AES-256-GCM, `backup-store` integrity verified + reuse, `image-process`, `outbox-batch` dedupe, `provider-health`, `quota-math` unknown-preserving, `realtime-hint`, `presence-typing`), 63 additional load tasks completed with 0 failed/0 auth failures, and screen-off execution passed 30/30 with the screen off throughout and the foreground service active (`.secrets/physical-workloads.out`, `.secrets/physical-bench.out`, `.secrets/screen-off-result.json`).
- **Cloud-only independence:** with NOVA `chatmesh-computemesh.service` stopped, staging root returned 200 and cloud load stage 2 passed 65/65 (0 5xx/429/other, p95 445 ms; `.secrets/cloud-load-cloudonly-stage2.json`). NOVA restarted and reconnected to the still-running phone automatically.
- **5-minute screen-off soak (not 1 h/6 h/24 h):** 117/117 submitted tasks completed, 0 task failures, 0 auth failures, phone process/PID stayed alive with screen off, battery 31–32 °C, thermalStatus 0, available memory 1,969–2,121 MiB, queue depth 0; one automatic TCP reconnect occurred (`transportConnects:2`, `transportDisconnects:1`) and 4 control-API requests timed out at 10 s during the disruption, then recovered (`.secrets/soak-5m.json`). Longer 1 h/6 h/24 h soaks, ADB USB/AOA transport benchmarks, full mode A–D resource comparisons, and measured offload benefit remain unexecuted.
- Synthetic daemon loopback test `.secrets/daemon-live-test.mjs`: 11/11 checks true including `sensitiveEncryptedAtRest` and `admittedWithFreshTelemetryAndWorkload`, 34 tasks, max 2 workers.

### 6.6 Final code checks

- Full Vitest on final code (`TEST_DATABASE_URL` local PostgreSQL): **50 files / 253 tests passed, exit 0**, 218.09 s (`.secrets/vitest-full-final.log`, `.secrets/vitest-full-final.exit`).
- `pnpm exec tsc --noEmit`: exit 0 (`.secrets/tsc-final.log`). Focused `failover.test.ts`: 7/7 PASS after the provisioning/fence changes (`.secrets/vitest-failover-fence-epoch.log`).
- Source commits on `feat/chatmesh`: `f3d9ed1`, `68fb4ab`, `45c05f3`, `b472572`, `166337d`, `2022fd9`; production `main`, production data, NOVA SSH/cloudflared/ZRAM/swap, and phone security settings were not changed; extra spend ₹0.

### 6.7 Final verdicts after this pass

- **Cloud staging sin1 burst stability:** **PASS** for measured 2/5/10/25/50-user stages (1,422/1,422, 0 5xx); 1 h/6 h/24 h soaks still not run. Raw Vercel runtime log retrieval remains blocked, so the `request_trace` lines must be observed in the Vercel dashboard or after log integration is fixed.
- **B97 distributed integrity:** **PASS** on current staging (122 placements, 166 conversations, 154 replica checks, 0 failures; `conv-1f` checkpoint source epoch 8).
- **Multi-writer cluster backup/restore:** **PASS** (2 active writer nodes, 122 placements, 0 failures).
- **Closed beta:** still **NO-GO** — remaining blockers are cloud browser realtime 21/21 on the latest staging deployment, live Google OAuth consent/callback, physical Android mic/camera call, physical ComputeMesh 1 h/6 h/24 h soaks + USB/AOA transport checks, and measured offload benefit. The prior cloud 5xx/B97 blockers and the physical phone install/Wi-Fi runtime blocker are closed.
- **Production:** **NO-GO** (unchanged; no production changes, no automatic failover, free-tier capacity, physical/OAuth verification gaps).
