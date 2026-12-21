# ChatMesh Final NOVA Performance Report

Date: 2026-12-21
Scope: NOVA laptop staging deployment for B89–B93 (final code revision `cd6330a49f5e66db96c054bb27816580541563ac`); production untouched; no reboot; SSH/cloudflared/swap/ZRAM/MGLRU/memory settings unchanged.
Evidence: NOVA read-only prechecks, `/home/aru/chatmesh-final/nova-load-result.json` and `nova-load-monitor.log`, local copies `.secrets/nova-load-result.json` (if copied) and `.secrets/nova-provider-nodes.json`, `.secrets/capacity-inputs.json`, `.secrets/nova-quota-latest.raw`.

## 1. Host and Service Baseline

| Check                    | Before                                                                                                                   | After deployment / after bounded load              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| Memory total / available | 3,363 MiB / 2,474 MiB                                                                                                    | available ~2,388 MiB (min during smoke ~2,301 MiB) |
| Swap used                | 0 B                                                                                                                      | 0 B                                                |
| ZRAM swap used           | 676 KiB (not used for paging); ZRAM `swapon` shows 0 B used                                                              | unchanged; auto-stop guard in place                |
| Temperature              | 38–40 °C during smoke                                                                                                    | 38–40 °C                                           |
| Services                 | `chatmesh-pg`, `chatmesh-api`, `chatmesh-gateway`, `chatmesh-outbox-worker`, `chatmesh-agent`, `nova-cloudflared` active | all active after smoke                             |
| Loopback IP              | `127.0.0.1` only; no 0.0.0.0 bind added                                                                                  | unchanged                                          |
| API `/healthz`           | `ok:true`, version 0.1.0                                                                                                 | `ok:true`                                          |
| API `/readyz`            | `ok:true`, db up, mode probe, latency 2 ms                                                                               | ok                                                 |
| Public health            | `https://chatmesh.clgwalamatch.in/healthz`                                                                               | OK                                                 |
| Gateway                  | health OK; `audience=laptop-ws-gateway`, 0 connections, 0 pending, `maxConnections=750`                                  | OK after smoke                                     |
| Backups                  | fixed bundle deployed; encrypted daily 565,623 B artifact for 9,096 rows; local restore-test PASS                        | checkpoint/daily/quota timers scheduled            |

Post-deploy localhost-only load endpoint was `http://127.0.0.1:3101`; no public high-volume traffic was sent and no live Ably publishes were expected from offline synthetic users.

## 2. Deployment Actions and Findings

1. Precheck snapshot captured; rollback copy created at `/var/lib/chatmesh/rollback/pre-final-20261221T134100Z`.
2. Fresh Next.js production build passed locally (`uOYw3UFqB7CjsciilBcyx`). NOVA standalone build failed on a Windows EPERM symlink (even elevated), so API bundle was assembled from the fresh `.next` plus the prior standalone runtime; `server.js` unchanged.
3. Migrations 0018/0019/0020 applied in the first deploy (21 total); migration **0021** (`outbox_events_pending_dedupe_unique`) applied at 2026-12-21T15:37:33Z in commit `cd6330a` deploy; **22 total**. Pending hints before/after migration 0/0; index present.
4. Outbox worker bundle failed at first start with `__dirname is not defined in ES module scope`; fixed by adding an esbuild banner for `fileURLToPath`/`dirname` and `__filename`/`__dirname`. Redeployed; active; log shows `outbox-worker started`. Final deploy (`cd6330a`) installed the coalescing worker bundle (`c1ef67a8…`) and fresh API `.next` (unchanged `server.js` `9f75b08…`), restarted API and outbox worker. NOVA's existing memory policy sets `defer_optional_jobs=true`, so the worker logs `outbox-worker deferred by NOVA: defer_optional_jobs`; this guard was not changed.
5. Old backup bundle (pre-`c111deb`) generated a manifest checksum mismatch due to the checksum timezone fix landed in `c111deb`. New backup bundle deployed; fresh encrypted backup restore-tested locally: PASS (9,096 rows, 16 tables, 14/14 critical checksums, `admin_audit_log=403`).
6. Quota timer ran 14:01:20Z: 34 samples stored, 28 unknown/null. Quota collector does not invent zero for unknown usage.
7. `CHATMESH_APP_MESH`/`CHATMESH_DB_NODES` remain unset: NOVA is single-DB; replication scheduler deployed but not target-enabled. Capture triggers were verified by smoke (75 messages-table capture rows for 50 new messages + updates).

## 3. Bounded Staging Smoke Load

Command: uploaded `final-load.mjs` executed by `/home/aru/chatmesh-final/nova-final-load.sh` via root `sudo -n` with auto-stop guard. 50 distinct synthetic users, 25 pairs, 3 s stage, 800 ms think, 0 s soak.

### Auto-stop guard thresholds

- Available memory < 450 MiB
- CPU PSI (10 s) ≥ 60
- IO PSI (10 s) ≥ 70
- Memory PSI (10 s) ≥ 30
- Monitor also sampled temp/load/ZRAM and logged every ~2 s; it did **not** trigger.

### Results

| Metric                       | Result                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup                        | 50 users, 25 pairs; 50/50 sign-ins OK; 0 auth 429; 4,384 ms                                                                                        |
| Stage                        | 50 concurrent users, ~11.2 s wall window (3 s target plus request completion)                                                                      |
| Attempted / OK               | 400 / 400 (100%)                                                                                                                                   |
| 429 / 5xx / other failed     | 0 / 0 / 0                                                                                                                                          |
| Message commits/s            | 4.47                                                                                                                                               |
| p50 / p95 / p99 / max        | 1,045.9 ms / 2,720.3 ms / 2,960.2 ms / 3,056.4 ms                                                                                                  |
| Feature outcomes             | auth_session, inbox, message_send, offline_queue_replay, message_sync, message_history, receipt_delivered, receipt_read all 50/50 OK, 0 429, 0 5xx |
| Message send latency         | p50 2,618 ms, p95 3,007 ms                                                                                                                         |
| Offline queue replay latency | p50 1,844 ms, p95 2,712 ms                                                                                                                         |
| History latency              | p50 563 ms, p95 598 ms                                                                                                                             |
| Harness RSS max              | 88 MiB                                                                                                                                             |
| Outbox pending               | 0 → 133 under pre-fix code; at final 0021 deploy precheck 0 pending, unique pending-dedupe index present                                           |
| Watermarks                   | avail_mb min ~2,301 (pre 2,474, post 2,388); cpu_psi10 max 5.06; io_psi10 max 13.72; mem_psi10 0.00; temp 38–40 °C; load1 max 0.93; swap used 0    |

### Integrity checks

- 50 run messages committed; 0 duplicate client IDs.
- `event_sequence_gaps`: 0 on local corrected query; staging smoke message-table capture rows 75; `replicationTargetsConfigured=0`; `replicationLagMs=null` (no remote target; unknown, not zero).
- Stream sequence mismatch in the initial staging harness JSON (`25`) reflects the old harness comparing message-only max sequence against conversation stream `last_sequence`, which also counts receipt events; corrected run-wide local SQL gave 0 gaps, 0 stream mismatches, 0 duplicate receipts and 0 inbox mismatches. The committed harness uses `message_events`. Re-running the full NOVA smoke was not done after the 0021 deploy; only health/migration checks were run.

## 3.1 Final 0021 Deployment State (2026-12-21T15:37Z–15:40Z)

| Item                   | Observed                                                                                                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployed commit        | `cd6330a49f5e66db96c054bb27816580541563ac` (recorded at `/home/aru/chatmesh-final/deployed-commit.txt`)                                                                                                                                                                   |
| API bundle             | fresh `.next` from `cd6330a`; `server.js` sha256 `9f75b0818a9f28dc5bb9b957e0c9b2624f144840ac8a853df8aed7c54c721165`                                                                                                                                                       |
| Outbox bundle          | sha256 `c1ef67a814d8ae53aac9d97508ce518561990f331de854acfc86570f83199d62`; worker active; NOVA defers optional jobs                                                                                                                                                       |
| Migration 0021         | sha256 `1323ccbba6cf71f0a700488291c5a0e4e347e38b78369901e7d90374a921852c`; `drizzle.__drizzle_migrations` = 22; unique index count 1                                                                                                                                      |
| Pending outbox hints   | 0 before migration / 0 after / 0 post-restart                                                                                                                                                                                                                             |
| Services               | `chatmesh-pg`, `chatmesh-gateway`, `chatmesh-api`, `chatmesh-agent`, `chatmesh-outbox-worker`, `nova-cloudflared` active; backup checkpoint/daily and quota timers active                                                                                                 |
| API health             | `/api/healthz` ok; `/api/readyz` ok (`db=up`, `mode=probe`, `pendingDeletions=0`, cold latency 1,533 ms)                                                                                                                                                                  |
| Public/gateway health  | `https://chatmesh.clgwalamatch.in/healthz` OK; gateway `connections=0`, `pending=0`, `maxConnections=750`                                                                                                                                                                 |
| Memory/swap            | available 2,467 MiB; swap used 0 B; ZRAM 676 KiB unchanged                                                                                                                                                                                                                |
| Cloudflare controllers | A: `standby`, `authorityEpoch=3`, `leaseActive=false`, version 6; B: `standby`, `authorityEpoch=2`, `leaseActive=false`, version 2 (observer/fenced-only `99d06129-cc50-459b-b837-e9d73ef9d740`); C: undeployed, health 404. Observer mode is **not** automatic failover. |

## 4. Performance Interpretation

- NOVA handled 50 concurrent distinct users with 100% success and no 429/5xx; p95 2.72 s is acceptable only for staging smoke, not a latency SLO for production.
- Memory headroom stayed >2.3 GiB available; swap stayed at 0; temperature stayed ≤40 °C; no pressure was put on ZRAM/swap or OOM behavior.
- Why slower than local (p95 2.72 s vs local 50-user p95 0.54 s): single small laptop, Next.js standalone single process, loopback Postgres on same host, TLS/proxy not in path, resource guard monitor overhead, and cold start. No optimization was attempted on NOVA beyond B89–B92 deployment; no changes to memory/ZRAM/swap/MGLRU/SSH/cloudflared.
- Laptop gateway registry state was `warning` in read-only snapshot even though gateway health reported 0 connections/0 pending/maxConnections 750; investigate heartbeat/registration before trusting it for production realtime. This pass did not fix that registry state.
- 500-user and 60-minute soak were intentionally **not** run on NOVA; substantial load was kept local/mock to protect the laptop and stay within user constraints.

## 5. Limitations / Unknowns

- Single-DB staging: no multi-target replication lag or target failover measured on NOVA.
- Replication scheduler deployed but idle: `partition_recovery_policies` empty → default policy; target behavior verified only in local tests.
- Outbox coalescing/retention is deployed and local-tested (5/5) but NOVA live dispatch is deferred by the host memory policy (`defer_optional_jobs=true`); 0 pending hints at final precheck.
- Both deployed Cloudflare controllers reported standby/inactive lease at final snapshot; no automatic failover exists and C is undeployed (404).
- NOVA gateway unchanged code hash from Phase 4B; full live WebSocket revalidation not rerun.
- Cloud provider usage unknown for 28/34 quota samples; no paid resources used; ₹0 extra spend.
- No production `main` deployment or production data change occurred.
