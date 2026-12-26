# ChatMesh + ComputeMesh — Phase 5 Report

Date: 2026-12-23 (UTC)
Branch: `feat/chatmesh` @ `b247a06` (plus this report commit)
Production: **not touched**; closed beta: **NO-GO**; production: **NO-GO**; extra spend: **₹0**.
Evidence root: `.secrets/` (ignored; not committed). All figures below are measured on staging or on the
physical NOVA + POCO M6 5G pair unless stated as not verified.

## 0. Verdict

Phase 5 found and fixed two cloud-staging realtime defects (quota collection cadence, outbox claim
partitioning), added signed control-plane discovery/failover to the auxiliary controller, instrumented
and optimized the ComputeMesh pipeline, measured modes B–D, and ran physical and DR checks. It did **not**
close all release gates. The 50-user staged cloud load failed its safety gate with HTTP 5xx; 100/200/500
were therefore not run. The literal 21/21 browser gate is 17/17 cloud-applicable + 4 documented N/A skips.
ComputeMesh offload is slower than local execution and remains disabled.

---

## 1. Architecture

```text
                         +-------------------------------------------+
                         |        Cloudflare Workers (control)       |
                         |  Account A        Account B       Account C|
                         |  Worker + DO      Worker + DO     Worker+DO|
                         |  /v1/routing      /v1/routing     /v1/routing
                         |  /v1/snapshot     /v1/snapshot    /v1/snapshot
                         |  /v1/op           /v1/op          /v1/op    |
                         +---------------------+---------------------+
                                               |
                     signed routing manifest + snapshots (HMAC, epoch/version)
                                               |
        +--------------------------------------+-------------------------------------+
        |                                                                             |
        v                                                                             v
+-------------------------------+                                     +-------------------------------+
| Vercel staging app (sin1)     |                                     | NOVA auxiliary controller     |
| chatmesh-staging-cloud        |                                     | optional, never mandatory     |
| - Next.js API / realtime      |                                     | - discovers endpoints from    |
| - Browser clients             |                                     |   signed /v1/routing          |
| - session/receipt/message     |                                     | - fails over A<->B<->C with   |
|   routes                      |                                     |   circuit breakers/backoff    |
+---------------+---------------+                                     +-------------------------------+
                |                                                         |
   control DB   |  mesh node DBs (DatabaseMesh, CHATMESH_APP_MESH=1)      |  optional compute path
   (Neon)       |  a2 writer, a3b replica                                 |  (OFFLOAD DISABLED)
 - users/auth   |  messages, outbox_events, inbox, streams                |  NOVA companion <--TCP--> POCO
 - provider     |  partition conv-d8 writer = a2                           |  (Wi-Fi TCP; ADB dev)
   registry,    |                                                         |
   placements   +--------------------+                                    |
 - realtime_sessions                |                                    |
 - control leases                   v                                    v
        |                  +-------------------+                +-------------------+
        |                  | Ably app 1/2      |                | LiveKit / R2 /    |
        +----------------->| Supabase realtime |                | backups (cloud)   |
                           +-------------------+                +-------------------+
```

- Cloud-only serving path does not require NOVA or the POCO. NOVA holds an optional control-plane replica and
  an optional ComputeMesh companion; stopping both physical nodes does not stop message/receipt/sync APIs.
- Critical routing/control state is replicated as signed snapshots across A/B/C and mirrored in the staging
  control DB (`routing_snapshots`); it is not stored only in one Durable Object or on NOVA. The emergency
  routing manifest (`services/cloudflare-control-plane/emergency-routing.example.json`) lists all controller
  URLs and policy and contains no secrets and no physical-node dependency.

---

## 2. Cloudflare control-plane audit

### 2.1 Deployed components

| Component                    | Deployment                                           | Notes                                                                                        |
| ---------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Worker A + `ControlPlane` DO | account `…45192` (`chatmesh-control-a…workers.dev`)  | SQLite-backed DO (`new_sqlite_classes`), `/v1/routing` manifest v2                           |
| Worker B + `ControlPlane` DO | account `…d03f53` (`chatmesh-control-b…workers.dev`) | independent account, authority account in live checks                                        |
| Worker C + `ControlPlane` DO | account `…977d81` (`chatmesh-control-c…workers.dev`) | independent account, manifest v2                                                             |
| Cloud scheduler Worker       | account suffix `5192`                                | cron `*/15 * * * *`; runs outbox, freshness, quota; daily maintenance 03:15 and backup 03:30 |
| NOVA auxiliary controller    | `/opt/chatmesh/computemesh/`                         | optional client of A/B/C; never required for cloud app                                       |

All three `/v1/routing` manifests returned HTTP 200, `manifestVersion: 2`, `controllerCount: 3`,
`signatureValid: true` (`.secrets/control-plane-p5-verify.json`). Normal authority was B, epoch 7, version 41.

### 2.2 Discovery, failover and failure handling (verified live)

- Clients/backends discover the secondary endpoint from any reachable controller's signed
  `GET /v1/routing`; the manifest is HMAC-signed with the shared control signing key and checked for
  signature, version and issue time before use. Stale version/issue manifests are rejected.
- `AuxiliaryController` orders endpoints with a preferred label first, then the rest; retries are bounded
  (`maxAttemptsPerEndpoint` ≤ 3, `maxTotalAttempts` ≤ 8; default 1 and 4), with exponential backoff + jitter.
  Per-endpoint circuits open after 3 failures and cooldown (default 15 s). Signed operations reuse the same
  `opId`, and non-transient application rejections (e.g. 409/421 authority responses) return immediately.
- Live evidence (`.secrets/control-plane-p5-verify.json`, `control-plane-dr-verify.json`):

| Scenario                                | Observed result                                                                                                                                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normal discovery                        | authority B, epoch 7, version 41, `degraded:false`                                                                                                                                                                            |
| A forced unreachable                    | discovery from B/C, `degraded:true`, `unavailable:["A"]`; signed op preferred A → B, attempts 2, HTTP 409 `AUTHORITY_LEASE_EXPIRED`; no loop; A circuit opened after 3 failures                                               |
| B (secondary) unreachable               | discovery `degraded:true`, `unavailable:["B"]`, authority view A; signed op preferred B → A, attempts 2, HTTP 421 `NOT_AUTHORITY` (fail-closed, no forced ownership)                                                          |
| A and C unreachable (only B reachable)  | authority B, `degraded:true`, `unavailable:["A","C"]`; signed op A → B, attempts 2, HTTP 409 app rejection returned without retry loop                                                                                        |
| All three unreachable, fresh controller | `authoritative()` throws `control_plane_unavailable_no_valid_lease`; `refreshEndpoints` returns `routing_manifest_unavailable`; signed op returns `CONTROL_PLANE_UNAVAILABLE` after 3 total attempts; all three circuits open |
| All unreachable, valid cached lease     | returns cached snapshot with `reason:"cached_snapshot_valid"`, `degraded:true`; after `now` advanced 120 s → `control_plane_unavailable_no_valid_lease` (fail-closed)                                                         |
| Fresh controller with discovered URLs   | recovers `degraded:false`                                                                                                                                                                                                     |

### 2.3 Residual control-plane limits

- Cross-replica consistency still uses a shared HMAC signing key and epoch/version reconciliation; there is no
  per-replica hardware key or quorum certificate. A compromised signer is not mitigated cryptographically.
- `AUTHORITY_OPERATOR_FENCED_ONLY=1` on all three controllers: automatic authority transfer is **not** enabled;
  operator-fenced recovery is required. A secondary Worker is reachable and discovery/failover work, but an
  isolated non-authority controller returns `NOT_AUTHORITY` instead of taking over.
- DatabaseMesh failover remains manual/fenced; no automatic partition failover was added or tested this pass.

### 2.4 Cloudflare free-tier limits (verified against official docs, 2026-12-23)

Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/),
[DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/).

| Resource               | Official Free limit                                                                                                                                                                                | Phase-5 design / usage                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Workers requests       | 100,000/day; excess returns Error 1027                                                                                                                                                             | 3 controllers on auxiliary traffic; scheduler 96 cron/day + a few hundred task HTTP calls/day; far below limit |
| Workers CPU            | 10 ms per HTTP request; 10 ms per Cron Trigger                                                                                                                                                     | controllers only sign/verify small JSON; no heavy CPU                                                          |
| Worker memory / size   | 128 MB per isolate; 64 MiB Worker                                                                                                                                                                  | tiny JS bundle                                                                                                 |
| Subrequests            | 50/request                                                                                                                                                                                         | controller ≤3 peer requests per reconcile                                                                      |
| Cron Triggers          | 5 per account, 15 min wall time, UTC; changes can take up to 15 min to propagate                                                                                                                   | 1 scheduler trigger (`*/15 * * * *`) in separate account                                                       |
| Durable Objects (Free) | SQLite backend only; 100,000 requests/day; 13,000 GB-s/day; 5 GB storage/account (1 GB per DO); 5M rows read/day; 100k rows written/day; free-tier operations fail when exceeded (no paid overage) | one `ControlPlane` DO per Worker; snapshot writes only on control ops; estimated well below limits             |
| SQL storage limits     | 8 MB row/value; 100 KB SQL statement; 10 GB per DO on Paid, 1 GB on Free                                                                                                                           | small authority snapshots and leases                                                                           |

Actual Cloudflare analytics counters were not retrieved in this pass; the usage figures above are design
cadence estimates, not measured billing counters. No paid plan, add-on or overage was enabled.

---

## 3. Provider failover matrix

Live browser harness evidence: `.secrets/rc-browser-cloud-evidence.json` (run 4, deployment `b247a06`),
logs `.secrets/rc-browser-cloud-4.log`. **17/17 cloud-applicable steps PASS, 0 failures, 4 documented skips.**

| Failure / switch                            | Result                      | Evidence detail                                                                                                                                     |
| ------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ably A → Ably B                             | PASS                        | both users switched to Ably B; message Delivered/Seen in UI (`Seen` after 2,116 ms; end-to-end step 3,378 ms); DB count 1                           |
| Ably B → Supabase primary                   | PASS                        | both users on Supabase; message Delivered/Seen (3,425 ms)                                                                                           |
| Supabase primary → cloud Ably failover      | PASS                        | both users switched back to Ably A                                                                                                                  |
| All providers unavailable                   | PASS                        | `realtimeEnabled:false`, 0 providers, 0 active sessions after reload; durable cursor sync still delivered messages; no false healthy realtime claim |
| Ably A/B/Supabase hints                     | PASS                        | 30 hints inspected: only keys `eventId`, `sequence`, `messageId`, `recipientId`, `conversationId`; no message content; recipient-scoped             |
| Duplicate messages across provider switches | PASS                        | 7 sent bodies; 0 duplicate rows; 0 missing/duplicate after switches                                                                                 |
| Multi-tab leader                            | PASS                        | one active session for `rc-u1`; both tabs synchronized; single session count                                                                        |
| Browser reconnect while offline             | PASS                        | `u2Recovered:true`; UI showed Delivered/Seen after reconnect (267 ms)                                                                               |
| Offline send pending → flush                | PASS                        | pending queued while offline, DB row 0 while offline, flushed and Delivered/Seen after reconnect (3,425 ms), `u2GotP:true`                          |
| Supabase project 3 failover                 | SKIP (N/A)                  | provider `supabase-chatmesh-3` is not configured in cloud staging                                                                                   |
| Supabase → NOVA gateway                     | SKIP (N/A)                  | cloud-only staging must not depend on NOVA gateway                                                                                                  |
| NOVA gateway message delivered seen         | SKIP (N/A)                  | same                                                                                                                                                |
| NOVA → cloud Ably switch                    | SKIP (replaced)             | replaced by `switch_supabase_to_cloud_ably_failover` (PASS)                                                                                         |
| Individual DB provider outage               | NOT TESTED live this pass   | DatabaseMesh acceptance/drill from Phase 4 exists; no live outage injection in Phase 5                                                              |
| Provider quota exhaustion                   | NOT INJECTED live this pass | stale quota → admission `stop` is implemented; scheduler now refreshes every 15 min so samples stay fresh                                           |

The 4 skips mean the original 21/21 gate is **not literally met** on cloud staging; 17/17 is the
cloud-applicable subset. Do not report this as 21/21.

---

## 4. ComputeMesh latency breakdown and optimization

### 4.1 Instrumented stages and proven bottleneck

Stage timings are recorded per task in memory (no per-task store reads after `01d2d66`):
`queueDelayMs`, `offerToAcceptMs`, `acceptToResultMs`, `offerToResultMs`, `totalMs`, plus transport byte
counters. Optimizations kept: immediate scheduler tick, serialized ticks (no double offers), client poll
25 ms, persistent TCP with keepalive, reconnect jitter, NOVA host guard (memory floor 300 MiB, PSI 20,
memory budget 320 MiB).

Physical stage benchmark before/after (`.secrets/stage-bench-before.json`, `stage-bench-after.json`; same
NOVA↔POCO Wi-Fi path):

| Workload               | Metric                                   | Baseline                   | Optimized                  | Absolute change             | % change        |
| ---------------------- | ---------------------------------------- | -------------------------- | -------------------------- | --------------------------- | --------------- |
| quota-math (small)     | client wall p50                          | 1,055.2 ms                 | 791.5 ms                   | −263.7 ms                   | −25.0%          |
| quota-math stages      | queue / offer→accept / accept→result p50 | 471 / 303 / 224 ms         | 135 / 248 / 269 ms         | −336 / −55 / +45 ms         | queue −71.3%    |
| checksum 256 KiB       | client wall p50                          | 1,089.6 ms                 | 956.7 ms                   | −132.9 ms                   | −12.2%          |
| compress 256 KiB       | client wall p50                          | 1,150.6 ms                 | 957.2 ms                   | −193.4 ms                   | −16.8%          |
| batch of 16 quota-math | wall / throughput                        | 12,349.7 ms / 1.30 tasks/s | 11,037.8 ms / 1.45 tasks/s | −1,311.9 ms / +0.15 tasks/s | −10.6% / +11.5% |

Baseline bottleneck was not computation; it was scheduler queue delay (poll interval/tick) plus
offer→accept on the phone. After optimizing scheduling/polling, remaining latency is dominated by phone-side
JSON/base64 handling and payload transmission (256 KiB checksum p50 2,123 ms with offer→accept 948 ms;
compress 256 KiB p50 2,239 ms with offer→accept 1,155 ms in Mode C). Android-side binary transport would
require an APK rebuild and owner reinstall; not done.

### 4.2 Bandwidth (`.secrets/bw-measure.json`, Mode C, transport byte deltas)

| Workload         | Tasks | Wall       | Bytes out | Bytes in | Result bytes | Request JSON vs wire                |
| ---------------- | ----- | ---------- | --------- | -------- | ------------ | ----------------------------------- |
| quota-math       | 8     | 5,557.4 ms | 6,682     | 14,033   | 2,592        | 153 B request                       |
| checksum 256 KiB | 3     | 5,662.5 ms | 1,400,362 | 6,274    | 321          | 349,590 B JSON vs ~466 KB wire/task |
| compress 256 KiB | 3     | 6,002.0 ms | 1,380,394 | 9,975    | 3,747        | 344,598 B JSON vs ~460 KB wire/task |

Base64 + JSON inflates 256 KiB payloads by about 1.33×, plus transport framing. Byte counters in the earlier
Mode JSON are zero because the script read the wrong nested field; use `bw-measure.json` for bandwidth.

### 4.3 Not implemented / not justified

Batch pipelining, parallel phone workers beyond existing cap 2, binary payload transport, content-addressed
caching, data-locality scheduling, and adaptive placement were not justified by the small-workload
measurements; existing bounded queues, host guard, backpressure and thermal/memory gates remain in place.
Offload stays disabled for production traffic.

---

## 5. Mode A–D comparison

The repository did not contain a recovered canonical Mode A–D definition; Phase 5 defined and measured:
**A** = cloud-only (offload disabled, no companion workload), **B** = NOVA companion idle overhead,
**C** = companion + POCO physical offload, **D** = NOVA in-process Node baseline. This mapping is explicit
and not presented as a pre-existing repo definition.

| Metric                     | A: cloud-only / offload disabled                                  | B: companion idle (20 s)              | C: companion + POCO (56 tasks, 67.7 s)                                                                          | D: NOVA local Node (72 tasks, 32.22 ms)                         |
| -------------------------- | ----------------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| ComputeMesh throughput     | N/A (no offload; cloud handles realtime/API)                      | 0 tasks                               | **0.83 tasks/s** (batch-16: 1.43 tasks/s)                                                                       | **2,234.85 tasks/s**                                            |
| End-to-end p50 / p95 / p99 | cloud-only stage 2: p95 445 ms (NOVA stopped; earlier run, 65/65) | –                                     | quota-math 768.2 / 835 / 881.8 ms; checksum 2,123.1 / 3,179.5 / 3,179.5 ms; compress 2,238.9 / 4,098 / 4,098 ms | quota-math p50 0 ms; checksum p50 0.51 ms; compress p50 1.85 ms |
| NOVA CPU                   | 0 (no companion)                                                  | 276.2 ms / 20 s = **1.38%**           | 7,174.1 ms / 67.7 s = **10.6% of one core**                                                                     | 35.28 ms for 72 tasks                                           |
| NOVA memory                | 0                                                                 | cgroup 41.1 MB current / 69.3 MB peak | cgroup 65.3 MB current / 69.7 MB peak                                                                           | Node RSS 65.8 MiB (59.9 before)                                 |
| NOVA swap / available      | unchanged                                                         | 0.7 → 0.7 MiB; available +6.2 MiB     | 0.7 → 0.7 MiB; available 2,282.5 → 2,253 MiB                                                                    | –                                                               |
| Phone CPU / memory         | 0                                                                 | idle                                  | PSS 45–49 MB, RSS 117–125 MB; phone CPU ticks +2,894 across v1+v2 (~28.9 s CPU total; tick resolution 10 ms)    | 0                                                               |
| Phone battery / thermal    | –                                                                 | –                                     | 28–30 °C, 100% charging, thermalStatus 0, screen off, app active, available 2,434 MiB                           | –                                                               |
| Task failures / retries    | –                                                                 | 0                                     | 0 failed (56/56)                                                                                                | 0                                                               |
| Bandwidth                  | cloud HTTP only                                                   | minimal heartbeat                     | quota-math ~0.8 KB out/task; 256 KiB workloads ~466 KB out/task                                                 | 0 network                                                       |

Net benefit check: Mode C adds **41–70 MB** of NOVA companion memory plus **45–49 MB PSS** on the phone and
**1.38% idle / 10.6% loaded CPU** on NOVA, while delivering **0.8–1.4 tasks/s** versus **2,235 tasks/s** local
Node (~0.06% of local throughput). Even compared with Mode A's zero companion overhead, there is **no net
benefit** for these small stateless workloads. The phone must not be treated as capacity; offload remains
disabled. Improvement highlights: scheduling/polling optimization cut quota-math p50 by 25.0%; Mode C
batch-16 throughput is 11.5% higher than the baseline 1.30 tasks/s, but still far below local Node.

---

## 6. Physical device stability

### 6.1 Five-minute screen-off soak (`.secrets/soak-5m.json`)

- 117/117 tasks completed, 0 failed, 0 auth failures; screen off 96.6% of samples; one automatic TCP
  reconnect (`transportConnects:2`, `transportDisconnects:1`) with 4 control-API timeouts during the
  disruption; no operator action needed.
- Battery 31–32 °C, thermalStatus 0, available memory 1,969–2,121 MiB; queue depth 0; recovery cache 48 KiB.

### 6.2 One-hour screen-off soak on NOVA/POCO

Evidence: `/tmp/cwm-soak1h/result.json` (copied to `.secrets/soak-1h-result.json`), script `.secrets/soak-1h.py`,
progress log `.secrets/soak-1h-progress.json`, NOVA journal `chatmesh-computemesh`.

- Window: started 2026-12-23T10:30:23Z, finished 11:33:24Z; harness loop duration 3,780.3 s (3,600 s active + 180 s drain cap).
- Submitted **1,417** tasks (quota-math + 128 KiB checksum every 5th task); **229** samples; screen-off **99.1%**;
  transport-connected **99.1%**; max queue depth **1**; max outstanding **2**.
- Daemon final counters: `failed:0`, `completed:1,654` cumulative since daemon start, `retried:3`,
  `staleResultsIgnored:1`, `duplicateEnqueues:72`, `authFailures:0`; `finalQueue` queued 0, offered 0,
  executing 0, failed 0. **72/72 idempotency re-enqueue checks returned `duplicate:true` and the same task id.**
- Battery **27–30 °C**, 100% charging, `thermalStatus:0`; NOVA available memory **1,921.1–2,418.9 MiB**;
  hostGuard ok throughout; daemon RSS **107.7 MB**; recovery cache 48 KiB; `screenOn` false in 99.1% of samples.
- Transport: **10 reconnect events (9 completed reconnects, one sample observed disconnected at t=2,911 s)**;
  disconnects clustered roughly every 3–5 minutes, then longer gaps; reconnect succeeded automatically, e.g.
  journal `transport closed; reconnecting` → `connected` in 0.4–0.5 s. Last error remained
  `transport_disconnected`; auth failures 0. Phone-side root cause was not captured (Android app / MIUI
  logs unavailable); the pattern is consistent with local socket resets, not auth or crash.
- Harness result is **`ok:false`** (do not report a clean pass): 34 control-call errors were counted by
  progress at 3,590 s (result keeps the first 20: 14 enqueue and 6 status calls, all Python `timed out` at
  the 10 s client timeout); the 180 s drain loop recorded only **173** terminal task lookups before its cap
  even though daemon final stats show failed 0 and empty queue. The bounded drain lookup (one GET per
  submitted id) and local control timeouts are harness/control-API limitations that must be fixed before a
  clean soak gate can be claimed. Admission samples included `healthy`, `expired`, `quarantined` and
  `unavailable` during reconnect windows; tasks still completed with 0 failed.
- 6-hour and 24-hour screen-off soaks were not run.

### 6.3 Longer soaks and lifecycle tests

| Test                                 | Status                            | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 6-hour screen-off soak               | NOT RUN                           | Session/time bound; no result fabricated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 24-hour screen-off soak              | NOT RUN                           | Session/time bound                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Wi-Fi disable/enable on phone        | PARTIAL / NOT A TRUE OFFLINE TEST | `cmd wifi set-wifi-enabled disabled` set `wifi_on=0` but the existing mesh TCP stayed connected (local link via phone USB tethering); `svc wifi disable` had no visible effect. Airplane mode (`cmd connectivity airplane-mode enable`) did drop the mesh TCP (observed disconnect, then reconnect `connects:2, disconnects:1`, lastError null) but also cut the laptop/NOVA upstream internet because the POCO supplies local connectivity; the remote cloud probe could not run in that state. State was restored (`airplane_mode_on=0`, wifi_on=1). |
| Android process termination/relaunch | NOT RUN                           | MIUI force-stop/relaunch is risky without owner interaction; documented blocker                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| NOVA companion stop/start recovery   | PASS                              | Service stopped (`inactive`), cloud-only probe passed, service restarted (`active`), transport reconnected (`connects:1, disconnects:0`), 3 new tasks completed with `result:true`, 0 failed; duplicate re-enqueue returned `duplicate:true`, same id (`.secrets/nova-restart-p5.log`)                                                                                                                                                                                                                                                                 |
| Pending-task recovery                | PARTIAL                           | Restart recovery of queued tasks while the phone was truly offline was not achieved (see Wi-Fi/airplane limitation). Run 2 enqueued 3 tasks and all 3 completed after service restart (`result:true`, 0 failed), but the phone was still reachable on the local link during that run. Idempotent re-enqueue 72/72 verified in the soak                                                                                                                                                                                                                 |
| NOVA reboot                          | NOT RUN / NOT AUTHORIZED          | Constraint forbids reboot without explicit authorization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| USB/ADB/AOA transport benchmark      | NOT RUN                           | AOA not available; only ADB forward/push-pull is possible; Wi-Fi TCP is the measured production path                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Sustained thermal/battery            | Partial                           | 5-minute + 1-hour soaks report temperature/thermal state; no multi-hour thermal run                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

---

## 7. Disaster recovery results (staging only)

### 7.1 Control plane

Covered in §2.2 (primary down, secondary down, A+C down, all down fresh, all down with valid cache,
expired cache). Evidence: `.secrets/control-plane-dr-verify.json`, `control-plane-p5-verify.json`.

### 7.2 Cloud-only independence from NOVA and POCO

- NOVA companion stopped (`inactive`) while cloud staging was probed on deployment `b247a06`: root HTTP **200**
  in 0.334 s; `/api/readyz` returned `ok:true, db:"recent_traffic", mode:"passive"`; rc1 login **200**;
  bootstrap **200** with realtime enabled and all three providers listed; direct message send **200**;
  duplicate send **200**, `duplicate:true`; mesh DB message count **1** for the test body; irrelevant
  outbox backlog present. Evidence: `.secrets/nova-restart-p5.log`, `.secrets/cloud-only-nova-offline.log`.
- Earlier cloud-only run with NOVA companion stopped: stage-2 load 65/65, 0 5xx/429, p95 445 ms
  (`.secrets/cloud-load-cloudonly-stage2.json`).
- Both physical nodes simultaneously offline was **not** fully isolated in this environment: enabling airplane
  mode on the POCO dropped the mesh transport (automatic reconnect worked) but also removed the laptop/NOVA
  upstream internet because the POCO provides local connectivity; the cloud probe failed with DNS resolution
  errors only during that window. When connectivity existed and NOVA was stopped, cloud staging remained
  usable as above. Phone Wi-Fi disable alone did not break the local mesh TCP link. Report this as partial,
  not as a proven both-offline result.

### 7.3 Message/receipt integrity and deduplication

- Direct cloud API idempotency: same `clientId` sent twice → both HTTP 200, second `duplicate:true`, exactly
  1 message row and 1 outbox row in the mesh DB (`.secrets/probe-cloud-bootstrap.json`, test message deleted).
- Browser harness: 7 sent bodies across provider switches, 0 duplicate/missing rows; multi-tab produced one
  active session and one message row; durable watermarks advanced on both sides (`last_delivered_sequence:1`,
  `last_read_sequence:1`).
- ComputeMesh: idempotency re-enqueue returned `duplicate:true` for all soak checks; no duplicate execution
  observed.

### 7.4 Outbox defects found and fixed this phase

1. `83ab7cc` (`9ca03c2` + `83ab7cc`): in DatabaseMesh mode the dispatcher counted realtime sessions on the
   partition node DB instead of the control DB, so active sessions were 0 and no hint was ever dispatched;
   and the scheduler collected quotas hourly while quota samples expired after 30 minutes, leaving cloud
   staging without realtime providers for up to 30 minutes of every hour. Count fixed to control DB; scheduler
   changed to every 15 minutes and redeployed (observed quota refresh at 10:45 UTC).
2. `b247a06`: `claimOutboxBatch` applied `LIMIT` before the mesh partition filter. Old pending hints for
   other/unplaced partitions filled every batch and were dropped in JS, starving owned conversations.
   Partition ownership is now filtered in SQL before `LIMIT`; verified live: receipt/status hints delivered
   (Delivered 795 ms, Seen 2,116–3,425 ms, offline flush 3,425 ms), 17/17 cloud-applicable browser steps PASS.
   As cleanup on staging only, 291 stale pending hint rows from earlier test runs were deleted (canonical
   messages/inbox were not touched: 1,332 messages and 364 inbox rows remained).
3. Remaining fairness note: oldest-first claiming means a large backlog of unowned/offline pending hints still
   delays newer hints until backoff grows or cleanup prunes them; staging cleanup was required once to expose
   the fix. Bounded retention currently prunes pending hints older than 7 days; consider newest-first or an
   offline-recipient drop policy in a follow-up.

### 7.5 Other DR scenarios

| Fault                                    | Status       | Result / reason                                                                                                                                                                                                                                             |
| ---------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NOVA offline (companion stopped)         | partial      | Earlier cloud-only stage 2 while NOVA companion stopped: 65/65, 0 5xx/429, p95 445 ms; current both-node probe in §7.2                                                                                                                                      |
| POCO offline                             | partial      | Covered during browser offline/reconnect tests; full physical Wi-Fi drop in §6.3                                                                                                                                                                            |
| Both physical nodes offline              | PARTIAL      | NOVA stopped + cloud probe PASS; simultaneous POCO offline could not be combined with a remote probe because airplane mode also cut the laptop/NOVA upstream. Airplane-mode TCP loss did trigger automatic companion reconnect (connects 2, disconnects 1). |
| Primary control plane unavailable        | PASS         | Signed failover A→B, bounded attempts, circuit breaker; §2.2                                                                                                                                                                                                |
| Secondary control plane unavailable      | PASS         | `degraded:true`, fail-closed `NOT_AUTHORITY`; §2.2                                                                                                                                                                                                          |
| All control planes unavailable           | PASS         | Fail closed fresh; cached lease served while valid, then closed; §2.2                                                                                                                                                                                       |
| Individual database provider unavailable | NOT RUN live | DatabaseMesh drill exists from Phase 4, not repeated Phase 5                                                                                                                                                                                                |
| Individual realtime provider unavailable | PASS         | Browser provider switches and all-unavailable cursor fallback; §3                                                                                                                                                                                           |
| Provider quota exhaustion                | NOT INJECTED | Quota-stale admission stop behavior exists; actual exhaustion not injected                                                                                                                                                                                  |
| Stale provider registry                  | partial      | Quota stale → admission stop verified in staging earlier; stale manifest/version rejection verified live for routing                                                                                                                                        |
| Network partitions                       | partial      | Simulated unreachable control endpoints + browser offline; full device network-partition matrix not run                                                                                                                                                     |
| Delayed or duplicate acknowledgements    | partial      | Duplicate send/clientId and duplicate enqueue verified; delayed ack fault injection not scripted                                                                                                                                                            |
| Health truthfulness                      | PASS         | `/api/readyz` returns `ok:false` when passive DB traffic is absent/unprobed; stale quota excludes providers; all-providers-unavailable reports `realtimeEnabled:false`                                                                                      |

---

## 8. Cloud application gates

| Gate                                  | Result                               | Evidence / blocker                                                                                                     |
| ------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Cloud browser realtime 21/21          | **17/17 applicable PASS, 4 SKIPPED** | `.secrets/rc-browser-cloud-4.log`, evidence `ok:true`; skips listed in §3. Literal 21/21 not achieved on cloud staging |
| Live Google OAuth consent + callback  | Initiation only                      | OAuth initiation verified (`accounts.google.com`, correct redirect URI/state/scope); no interactive consent/callback   |
| Physical mic/camera call              | NOT RUN                              | Requires owner + second participant                                                                                    |
| Offline message outbox recovery       | PASS                                 | Browser offline pending → flush → Delivered/Seen; durable cursor fallback                                              |
| Message delivery + deduplication      | PASS                                 | Browser duplicate checks + direct API idempotency + outbox dedupe                                                      |
| Block, unmatch, deletion              | Not re-run this pass                 | Earlier Phase 4 coverage; no new Phase-5 browser evidence                                                              |
| Presence, typing, read receipts       | Partial/read receipts PASS           | Delivered/Seen watermarks and hint content PASS; typing/presence not separately exercised in this run                  |
| Cross-provider failover               | PASS                                 | Ably A↔B, Ably↔Supabase, all-unavailable fallback                                                                      |
| Browser cache/memory-leak             | NOT RUN                              | No memory-leak/heap profile run                                                                                        |
| Provider quota accounting             | Partial/estimate                     | Quota collection works on 15-min cadence; billing-level/API counters remain unknown                                    |
| Staged load 50/100/200/500            | **FAILED at 50**                     | See §8.1; 100/200/500 not run after safety stop                                                                        |
| 60-minute application soak after load | NOT RUN                              | Blocked by staged load failure                                                                                         |

### 8.1 Staged load result on current staging deployment (`b247a06`)

- Stage 50 (fixture 50 users, 25 pairs, setup 36.2 s, auth signins 50/50, 0 signin 429):
  **1,548 attempted, 1,049 successful, 463 HTTP 5xx, 36 other failures, 0 HTTP 429, p50 268.2 ms,
  p95 691.3 ms, p99 965.2 ms, max 1,604.7 ms, 11.63 msg/s**.
  Safety stop triggered (`safety_threshold_at_50`); exit stopped.
  Evidence: `.secrets/cloud-load-stage-50-failed-1112.json`, `.secrets/cloud-load-staged-failed-1112.json`,
  `.secrets/cloud-load-p5.log`.
- Failure samples were `500/503 UNAVAILABLE` (sanitized app errors) concentrated at 11:11:52 UTC across
  `receipt_read`, `message_history`, `message_send`, `message_sync`, `receipt_read`, `inbox`,
  `offline_queue_replay`; Vercel runtime logs could not be fetched (integration timeout), so raw stack traces
  are unavailable.
- Direct DB connection probe after the run: control DB `max_connections=112` with **84 idle connections**
  (oldest idle > 4 min; one idle connection had been idle ~51 min) plus load connections; mesh a3b had 33 idle
  connections, a2 had 4 idle. Neon URLs are direct endpoints (no `-pooler`). The app pool default is 5
  connections per serverless instance (`DATABASE_POOL_MAX`), so warm serverless instances plus a 50-user burst
  can exceed the direct endpoint's 112-connection cap. This is the most likely cause of the burst 5xx, but
  without runtime logs it is classified as a strong DB-connection-cap correlation, not a proven root cause.
- An earlier run on an older deployment had passed 2/5/10/25/50 stages (total 1,422/1,422, 0 5xx) before the
  Phase-5 deployment; that evidence is historical and **does not** validate `b247a06`, which failed stage 50.
- 100/200/500 were not started after the safety stop. With direct Neon endpoints capped at 112 connections,
  200/500 cannot pass without a connection pooler/proxy or a different DB plan; no paid upgrade was made.
- Fixture cleanup/verification: the load harness's own end-of-run DB checks query the control DB while
  messages/outbox live in the mesh writer DB, so its `messagesCommittedByRun:0` is a harness limitation; the
  browser harness and direct API probes verified mesh DB rows separately.

---

## 9. Resource consumption measurements

| Resource                          | Measurement                                                                                                                                                               |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NOVA host                         | AMD Athlon 300U, 3.3 GiB usable RAM, 1 TB HDD; companion service `chatmesh-computemesh.service`                                                                           |
| Companion idle (Mode B, 20 s)     | CPU 276.2 ms = 1.38%; cgroup memory 41.1 MB current / 69.3 MB peak; NOVA available 2,282.6 → 2,288.8 MiB; swap 0.7 → 0.7 MiB                                              |
| Companion loaded (Mode C, 67.7 s) | CPU 7,174.1 ms = 10.6% of one core; cgroup memory 65.3 MB current / 69.7 MB peak; NOVA available 2,282.5 → 2,253 MiB; swap 0.7 → 0.7 MiB                                  |
| Companion during 1 h soak         | daemon RSS ~106–107 MB; host available ~2.1–2.26 GiB; PSI 0; swap 0.7 MiB; hostGuard ok                                                                                   |
| POCO during Mode C                | battery 28–30 °C, 100% charging, thermalStatus 0, screen off, app active, available 2,434 MiB, workerCount 2, queueDepth 0, recovery 48 KiB; PSS 45–49 MB, RSS 117–125 MB |
| Mode D local Node                 | CPU 35.28 ms; RSS 65.8 MiB                                                                                                                                                |
| Cloud staging DB connections      | control max 112, observed 84 idle after load; a3b 33 idle, a2 4 idle; direct endpoints (`-pooler` not used)                                                               |
| ComputeMesh bandwidth             | §4.2 (quota ~0.8 KB out/task; 256 KiB workloads ~466 KB out/task)                                                                                                         |
| Paid spend                        | ₹0; no paid services enabled                                                                                                                                              |

---

## 10. Git and deployment status

- Branch: `feat/chatmesh` at `b247a06` (pushed to `origin`). `origin/main`: `e2fa60b`.
  Divergence vs `main`: 327 files changed, 84,086 insertions, 1,218 deletions (includes earlier Phase 1–4
  work); migrations added: `0020_chatmesh_final_hardening.sql`, `0021_chatmesh_outbox_coalescing.sql`,
  `0022_chatmesh_quota_counters.sql`, `0023_chatmesh_computemesh.sql`.
- Phase-5 commits on `feat/chatmesh`:

| Commit    | Change                                                                                   |
| --------- | ---------------------------------------------------------------------------------------- |
| `67a1007` | Instrument ComputeMesh pipeline stages; add NOVA host resource guard                     |
| `22ee49f` | Dispatch ComputeMesh offers immediately; poll task results faster                        |
| `9c7c682` | Serialize ComputeMesh scheduler ticks to prevent double offers                           |
| `816ea27` | Add ComputeMesh transport byte counters for bandwidth measurement                        |
| `01d2d66` | Avoid synchronous store reads in ComputeMesh timing summary                              |
| `2c5d9f3` | Signed routing manifests, endpoint discovery/failover, circuit breakers, bounded retries |
| `9ca03c2` | Count realtime sessions on control DB when dispatching mesh outbox                       |
| `83ab7cc` | Collect provider quotas every 15 minutes in cloud scheduler                              |
| `b247a06` | Filter mesh outbox ownership before `LIMIT` when claiming hints                          |

- Vercel staging: production alias `https://chatmesh-staging-cloud.vercel.app` points to
  `dpl_Ca28Ji9CySpSFC72L5FUUN96wuJq` — source `b247a06`, READY, `readySubstate:PROMOTED`,
  `aliasAssigned:true`, region sin1, project `prj_CJ5e0DCEINgP656TmEXDIZlfaH7c`.
  Previous staging deployment `dpl_C8Untj4hvgHnPRdtNEojogpqM29t` (`83ab7cc`) was promoted earlier; the
  pre-Phase-5 production-target deployment was `dpl_H3rKJqhnKBUy3iMxsaGAKzgKcgp8`.
- Cloudflare: control-plane Workers A/B/C deployed with `/v1/routing` manifest v2 and authority-fenced-only;
  cloud scheduler Worker deployed with schedule `*/15 * * * *`.
- CI: `.github/workflows/ci.yml` runs on pull requests and pushes to main; `.github/workflows/android.yml` runs
  only on main pushes touching `android/` or manual dispatch. No required-check result has been observed for
  this branch yet (no PR opened until this report is pushed).
- Local checks this pass: `pnpm exec tsc --noEmit` exit 0; ESLint on changed files exit 0; focused Vitest
  `scheduler.test.mjs` + `aux-controller.test.ts` 15/15 pass. Full repository suite was not re-run; DB-backed
  tests are blocked when `TEST_DATABASE_URL` is unset (pre-existing setup parse error in
  `outbox-multi-partition.test.ts`).

---

## 11. Main merge-readiness checklist

| #   | Gate                                                                    | Status                               | Exact reason                                                                                                                                                                                                                                                                                     |
| --- | ----------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | All required CI checks pass                                             | NOT VERIFIED                         | PR not opened yet; local tsc/eslint/focused tests pass; full suite not run                                                                                                                                                                                                                       |
| 2   | No unresolved critical/high reliability defects                         | **FAIL**                             | 50-user cloud load failed with 463 HTTP 5xx + 36 other failures; DB connection cap correlation; 100/200/500 not run; stale hint backlog fairness note                                                                                                                                            |
| 3   | Cloud-only operation verified independently of NOVA and POCO            | PARTIAL / PASS for NOVA independence | NOVA companion stopped: root 200 (0.334 s), readyz ok, login 200, bootstrap 200 with realtime, send 200 and duplicate:true, msgCount 1; earlier stage-2 load 65/65 p95 445 ms. Both physical nodes simultaneously offline was not fully isolated (airplane mode cut upstream internet); see §7.2 |
| 4   | Primary and secondary control-plane failover verified                   | **PASS (with limits)**               | Live signed discovery/failover A→B, A+C→B, B down fail-closed, all down fail-closed/cache expiry; automatic authority transfer remains disabled (operator-fenced)                                                                                                                                |
| 5   | Core cloud user journeys pass                                           | **FAIL**                             | 17/17 cloud-applicable browser steps pass, but literal 21/21 not met (4 N/A skips); live Google OAuth consent/callback and physical mic/camera call not done; 60-min application soak not run                                                                                                    |
| 6   | Required physical verification complete for enabled production features | **FAIL / PARTIAL**                   | Offload disabled; 5-min soak and 1-hour soak (harness ok:false due 34 control timeouts + 173/1,417 drained; daemon failed 0) only; 6 h/24 h soaks, Android process kill, NOVA reboot, ADB/AOA benchmark not run; companion stop/start recovery PASS                                              |
| 7   | Database migrations verified and backward compatibility assessed        | PARTIAL                              | Migrations 0020–0023 exist and 23 were applied on staging earlier; backward compatibility not fully assessed this pass                                                                                                                                                                           |
| 8   | Secrets and environment variable audit completed                        | PARTIAL                              | `.secrets`/`.env.local` ignored; earlier Phase-4 secret scan 0 hits; no new tracked secrets; rerun scan before merge                                                                                                                                                                             |
| 9   | Rollback procedure tested                                               | PARTIAL                              | NOVA staging rollback directory exists from earlier release; Vercel staging rollback and production rollback not tested this pass                                                                                                                                                                |
| 10  | Final release candidate reviewed                                        | NOT DONE                             | Blocked by gates 2, 3, 5, 6                                                                                                                                                                                                                                                                      |

Merge to `main` and production promotion are **NO-GO**.

---

## 12. Outstanding blockers (exact reasons)

1. **Staged cloud load fails at 50 users on `b247a06`**: 1,548 attempts, 463 HTTP 5xx (`500/503 UNAVAILABLE`),
   36 other failures, safety stop. Neon control endpoint `max_connections=112` with 84 idle serverless
   connections and no `-pooler`; 100/200/500 not attempted after stop. Requires connection pooling/pool sizing
   (and clean rerun of 50/100/200/500) before beta.
2. **Literal cloud browser 21/21 not met**: 17/17 cloud-applicable steps pass; 4 skipped because
   `supabase-chatmesh-3` is not configured in cloud staging and NOVA gateway steps are intentionally replaced
   by cloud failover.
3. **Live Google OAuth consent and callback** not completed; requires owner interactive consent with an
   approved account. Initiation only was verified.
4. **Physical microphone/camera call** not run; requires physical devices and a second participant.
5. **Long physical soaks / lifecycle**: 1-hour soak completed but harness `ok:false` (34 control-call
   timeouts, 173/1,417 terminal lookups in the drain cap; daemon `failed:0`, queue empty); 6-hour and 24-hour
   screen-off soaks not run; phone-offline recovery not isolated because `cmd wifi` disable left the local
   mesh TCP up and airplane mode cut the laptop/NOVA upstream (automatic reconnect after airplane-mode TCP
   loss was observed); Android process termination/relaunch not run (MIUI restrictions/risk); NOVA reboot not
   authorized; AOA unavailable and ADB-forward benchmark not run. NOVA companion stop/start recovery PASS.
6. **60-minute application soak after staged load** not run because staged load failed.
7. **DatabaseMesh / database-provider DR**: automatic failover absent (manual fenced recovery only);
   individual DB-provider outage and quota-exhaustion fault injection not run live this pass.
8. **Observability**: Vercel runtime logs cannot be retrieved through the connected integration (timeout);
   raw `request_trace` server error lines unavailable, so 50-user 5xx root cause is correlated (DB
   connections) but not proven from server logs.
9. **ComputeMesh offload has no net benefit on tested workloads**: 0.83–1.43 tasks/s vs 2,235 tasks/s local
   Node; 41–70 MB companion + 45–49 MB phone PSS; offload remains disabled. Binary payload transport and
   Android-side latency work were not done; physical ADB/AOA transport benchmark was not done.
10. **Provider quota/billing counters** remain partly unknown; Cloudflare usage counters are estimates from
    cadence, not analytics-verified; actual Neon/Ably/Supabase billing totals are not fully known.
11. **Cloudflare control plane**: shared HMAC key, no per-replica hardware key/quorum certificate; automatic
    authority transfer not enabled (`AUTHORITY_OPERATOR_FENCED_ONLY=1`); secondary failover is discovery +
    fail-closed routing, not automatic ownership takeover.
