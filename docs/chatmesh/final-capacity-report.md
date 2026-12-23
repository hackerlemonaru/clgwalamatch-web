# ChatMesh Final Capacity Report

Date: 2026-12-21
Scope: staging hardening branch `feat/chatmesh`; production untouched; extra spend ₹0.
Evidence: `.secrets/capacity-inputs.json`, `.secrets/nova-quota-latest.raw`, `.secrets/final-load-full.json` (local load/soak, corrected integrity fields), `.secrets/load-integrity-corrected.json` (exact SQL and results), `.secrets/outbox-before.json`, `.secrets/outbox-after.json`, `.secrets/outbox-test.log`, `.secrets/nova-load-result.json` (NOVA bounded smoke), `.secrets/ably-fullstats.json`, `.secrets/ably-incident-report.txt`, Phase 4C query-count measurements.

## Status labels

| Category         | Meaning in this report                                                    |
| ---------------- | ------------------------------------------------------------------------- |
| Implemented      | Code/migration exists in the branch.                                      |
| Local-tested     | Measured on loopback Postgres 17 (`127.0.0.1:56432`) with the final code. |
| Staging-deployed | Deployed to NOVA staging on 2026-12-21.                                   |
| Staging-verified | Observed against running NOVA staging.                                    |
| Estimated        | Calculated from code paths/query counts; not a live mesh measurement.     |
| Unknown          | Not measured; **never treated as zero**.                                  |

## 1. Measured Workload Baseline

### 1.1 Distinct-user local HTTP load (staging-sized app, loopback DB)

All users were distinct synthetic accounts (`load-<runId>-*`); each user authenticated, read inbox, sent a message, replayed an offline queued message, synced, read history and wrote delivered/read receipts. Capacity targets: **50 / 100 / 200 / 500 concurrent users**, 8 s stage, 300 ms think time. Local server `127.0.0.1:3100` with loopback Postgres; this is a functional/server-side capacity test, not a cloud-quota measurement.

| Stage          | Attempted |    OK | 429 | 5xx | Message commits/s |      p50 |      p95 |      p99 |
| -------------- | --------: | ----: | --: | --: | ----------------: | -------: | -------: | -------: |
| 50 concurrent  |     1,200 | 1,200 |   0 |   0 |             15.20 |   381 ms |   542 ms |   602 ms |
| 100 concurrent |     1,600 | 1,600 |   0 |   0 |             16.99 |   655 ms |   974 ms | 1,146 ms |
| 200 concurrent |     1,600 | 1,600 |   0 |   0 |             17.71 | 1,266 ms | 1,997 ms | 2,028 ms |
| 500 concurrent |     4,000 | 4,000 |   0 |   0 |             15.47 | 3,515 ms | 5,996 ms | 6,764 ms |

Queue growth (`outbox_events` pending) under the **pre-fix** code: 1,623→1,934 (50 stage), →2,168 (100), →2,368 (200), →3,040 (500), then →13,045 during the 60-minute soak (+10,005 for 5,559 messages, ~1.8 pending rows/message). Synthetic recipients had no live realtime session; old code inserted duplicate pending hints whenever prior hints were in backoff. **Post-fix local HTTP smoke on the rebuilt server** (`cd6330a`, `.secrets/after-load-smoke.json`, 50 users, 5 s stage): 750/750 OK, 0 429/0 5xx, 50 auth checks total (1/user), 100 messages committed, pending 1→51 (+50), **exactly 1 pending hint per 51 recipients (max=min=1)**. **Unit-style offline test:** 2,000 offline messages → 1 pending hint (`coalesced_count=1,999`), 2,000 canonical messages/events preserved, 0 offline dispatch claims, 10 sync pages recovered all 2,000, reconnect produced 1 publication (`.secrets/outbox-after.json`). Published/stale hints are pruned after 7 days. This is bounded notification storage, not message loss.

Integrity (corrected run-wide SQL, `.secrets/load-integrity-corrected.json`, run `mxxcdx6m` stages+soak): **250 conversations, 5,559 messages, 16,677 events** (5,559 `message.created` + 5,559 `receipt.delivered` + 5,559 `receipt.read`); 0 duplicate canonical IDs, 0 duplicate client IDs, 0 event sequence gaps, 0 missing event sequences, 0 stream mismatches, 0 missing/orphan message-created events, 0 duplicate receipts, 0 receipt watermark regressions, 0 inbox projection mismatches (500/500 inbox rows), 5,559 captured message inserts. The harness initially compared message-only sequence numbers while receipt events share the conversation event sequence, producing false gaps; corrected verification uses `message_events`. Invalid legacy fields in `.secrets/final-load-full.json` were set to 0 with an `integrityCorrection` note.

### 1.2 60-minute soak (local)

Command: `final-load.ts --soak-seconds=3600 --soak-users=50 --soak-think-ms=35000` (50 distinct users, each loop exercises auth, inbox, send, offline replay, sync, history, delivered/read receipts).

- Result file: `.secrets/final-load-full.json` / `.secrets/final-load-full.log`.
- **Result: 40,472 attempted; 40,422 OK; 50 HTTP 429 (all `auth_session`); 0 HTTP 5xx; 0 other failures; success rate 99.88%; p50 32 ms, p95 487 ms, p99 737 ms; 5,559 messages committed; harness RSS max 299 MiB; no safety stop.**
- **429 cause:** Better Auth's default in-memory rolling window (100 requests/60 s per IP+path) was hit by the harness calling `GET /api/auth/get-session` every ~35 s; each user reached 101 calls near minute 57. Production limiter unchanged; harness now checks once at start and every 5 minutes. No 5xx occurred.
- Replication lag target measurement: **Unknown** in this local single-DB run (no remote target configured). `replication_changes` capture rows are measured (5,559 message inserts captured for the run); target apply lag is covered by local dbmesh replication tests, not by this soak.

### 1.3 NOVA staging bounded smoke

50 distinct users, 3 s stage, 800 ms think time, against `http://127.0.0.1:3101` on NOVA; auto-stop thresholds active (available memory <450 MiB, CPU PSI ≥60, IO PSI ≥70, memory PSI ≥30).

| Metric                          | Observed                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth setup                      | 50/50 OK, 0 429, 4.38 s                                                                                                                                 |
| Attempted / OK                  | 400 / 400                                                                                                                                               |
| 429 / 5xx                       | 0 / 0                                                                                                                                                   |
| Message commits/s               | 4.47                                                                                                                                                    |
| p50 / p95 / p99                 | 1,046 ms / 2,720 ms / 2,960 ms                                                                                                                          |
| Available memory before → after | 2,474 MiB → 2,388 MiB (min during run ~2,301 MiB)                                                                                                       |
| Swap used                       | 0 MiB before and after                                                                                                                                  |
| Temperature                     | 38–40 °C                                                                                                                                                |
| CPU/IO/memory PSI (10 s)        | max 5.06 / 13.72 / 0.00                                                                                                                                 |
| Message capture                 | 50 run messages committed; 0 duplicate client IDs; `replication_changes` messages-table rows 75; `replicationTargetsConfigured=0`; lag **unknown/null** |
| Outbox queue                    | pending 0 → 133 after the pre-fix smoke; at final 0021 deploy precheck pending 0; unique pending-dedupe index present                                   |
| Services after                  | `chatmesh-pg`, `chatmesh-api`, `chatmesh-gateway`, `chatmesh-outbox-worker`, `chatmesh-agent`, `nova-cloudflared` active; health/ready OK               |

NOVA remains single-DB (`CHATMESH_APP_MESH` unset), so this proves the laptop can serve the bounded staging smoke without memory/swap pressure; it does **not** validate multi-target mesh replication lag.

### 1.4 Measured query counts per logical operation (local, Phase 4C final code)

| Operation         | Before optimization | Final measured | Notes                                                                             |
| ----------------- | ------------------: | -------------: | --------------------------------------------------------------------------------- |
| Message send      |                  14 |         **11** | Message insert, stream counter, events, inbox, idempotency, outbox in transaction |
| Receipt (each)    |                  15 |         **10** | Delivered/read event + inbox/outbox update                                        |
| Sync              |                   3 |          **2** | Cursor-based event read + metadata                                                |
| Outbox dispatch   |                  10 |          **4** | Claim, publish attempt, ack/backoff                                               |
| Backup checkpoint |                 127 |         **15** | Manifest/checkpoint path                                                          |

These are single-database query counts; distributed DatabaseMesh adds the overhead in §2.

## 2. DatabaseMesh Overhead (separate from single-DB counts)

Implemented in `lib/chatmesh/dbmesh/*`; local-tested with dbmesh tests; not live-enabled on NOVA (`CHATMESH_APP_MESH` unset; replication scheduler deployed but idle). Therefore all mesh overhead below is **Estimated** unless marked measured.

| Overhead source                        | Cost model                                                                                                          | Status/evidence                                                                                                                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Placement lookup / authority read      | 1–2 cached control-plane or DB reads per conversation open/auth; amortized across sends                             | Implemented, local-tested; stale-epoch/fencing tests pass                                                                                                                                                                               |
| Global auth + block/eligibility        | 1–2 DB reads per message send                                                                                       | Implemented; counted as post-baseline addition, estimated                                                                                                                                                                               |
| Replication capture trigger            | 1 extra row per changed replicated row                                                                              | **Measured local:** 42,585 `replication_changes` rows for 2,674 messages (~15.9 change rows/message across messages, events, receipts, inbox, outbox); NOVA smoke: 75 messages-table capture rows for 50 new messages + receipt updates |
| Replication apply on designated target | 2–3 DB ops per captured batch/row; at most one required standby by default (B91)                                    | Implemented, local-tested; not staging-enabled                                                                                                                                                                                          |
| Target ack + checkpoint                | 2–5 ops per batch; checkpoint timer writes manifest                                                                 | Local-tested; NOVA backup checkpoints OK                                                                                                                                                                                                |
| Reservation / capacity lease           | 3–5 ops per provider allocation/refresh, not per message                                                            | Implemented; local-tested                                                                                                                                                                                                               |
| Reconciliation / maintenance           | Periodic prune/scan; event-driven except timers                                                                     | Local-tested; no idle provider polling unconditionally                                                                                                                                                                                  |
| Offsite backup                         | Daily encrypted dump + manifest/checkpoint; NOVA measured backup 565,623 bytes encrypted for 9,096 rows / 16 tables | Staging-verified restore test PASS                                                                                                                                                                                                      |

**Estimated per-message DB query envelope** (writer + receipts + sync/outbox, excluding async backup): single-DB measured components sum to ~39–50 queries per send loop (send 11 + 2 receipts ×10 + sync 2 + outbox 4 + inbox/history/auth ~2–8). Add mesh/global-auth ~4–7 writer queries and ~3–5 target queries per replicated change batch. Treat ~55–70 writer-equivalent queries per send loop as an **estimate**, not a measurement; cloud provider overhead and actual mesh lag remain **unknown** until a multi-node target is enabled.

### Replication-induced compute and idle behavior

- B91 policy designates **at most one** required standby by default (`standby`/`nova-recovery`/`offsite-backup`/`none` modes; 0–2 targets max), preferring non-Neon eligible targets. This removes earlier unconditional replication to every active DB and its wakeups.
- Local replication tests confirm only the designated target is contacted and no unconditional idle polling timers run. **Local-tested.**
- Earlier Phase 4C live Neon check observed compute autosuspend after ~315 s idle; this pass did **not** re-run a live Neon idle-suspend/compute measurement because NOVA staging is single-DB and no cloud chat-store target is enabled. Current-month Neon usage/consumption is **undefined in quota samples (unknown)** — not zero.
- Neon free plan: 100 CU-hours/project/month, 1 GB storage/project (20 GB/account), 5 GB public transfer, 5-minute scale-to-zero. With a 25% reserve, usable compute is 75 CU-hours/project/month. At 0.25 CU average, that is ~300 active hours/project/month (~10 h/day); two chat-store projects provide ~600 active hours/month before reserve. If a workload keeps a project awake longer or uses more than 0.25 CU, exhaustion occurs earlier. Actual CU usage depends on query volume and awake hours — **unknown** without live activity.
- Exhaustion behavior: when provider quota/capacity is exhausted or unknown, the quota/admission layer marks the provider unavailable/unknown, stops new allocations, and existing clients fall back via placement/failover; API-level per-user limits return HTTP 429; outbox delivery retries with backoff. Unknown is never zero, so the admission controller does not assume headroom. Staging shows `laptop-ws-gateway` state `warning` in the registry snapshot while the gateway health endpoint itself reports 0 connections/0 pending; placement should prefer healthy providers until resolved.

### 2.1 Measured aftermath of the distributed staging drill (2026-12-22)

Source: `.secrets/neon-drill-aftermath-measurement.json`, `.secrets/neon-ops-after-suspend.json`, `.secrets/mesh-storage-measurement.json`.

- **Measured Neon idle/suspend:** after the drill, A2 became `idle` at 20:39:16Z (last active 20:30:16Z; 540 s observed to suspend) and A3B became `idle` at 20:39:16Z (last active 20:31:30Z; 466 s observed to suspend). Both run fixed 0.25 CU. Note the provider `suspend_timeout_seconds` field reads 0 while actual autosuspend occurred about 8–9 minutes after last active.
- **Measured wake-ups and compute:** since the drill each endpoint had 2 `start_compute` wake-ups and 3 `suspend_compute` operations. Provider project fields report A2 compute_time 2,702 s, active_time 10,728 s, data transfer 3,179,036 B; A3B compute_time 2,494 s, active_time 9,896 s, data transfer 2,159,742 B. At 0.25 CU fixed this is ≈0.19 CU-h (A2) and ≈0.17 CU-h (A3B) of compute for the period. Storage fields report 0; monthly billing CU-hours remain unknown (`consumption_history` 404), not zero.
- **Measured replication/storage overhead:** local control DB 12,548,639 B and recovery target 11,663,027 B after the drill. Recovery target holds 12 verified baselines (32,768 B), 16 target checkpoints (32,768 B), 72 messages (163,840 B), 76 events (139,264 B), 12 outbox hints (114,688 B) and 18 transfer staging rows (122,880 B). `replication_changes` and `replication_work` are 0 rows (40,960 B / 16,384 B table allocation) after acknowledged rows were pruned and demoted-source logs cleaned. Replication capture rows therefore do not accumulate when retention runs; per-table metadata overhead is tens of KB, not MB, at drill scale.
- **Forecast correction from measured behavior:** idle endpoints cost 0 CU; awake cost is 0.25 CU-h per active hour. With the 25% reserve (75 usable CU-h/project) that is ~300 active h/project/month, and two projects ~600 active h/month. The measured 8–9 minute autosuspend means bursty traffic that leaves gaps ≥9 min avoids compute during idle gaps; continuous 24/7 activity still consumes 0.25 × 24 × 30 = 180 CU-h/month/project, so 500 DAU continuous heavy load still exceeds free compute unless traffic is spread across projects and idle gaps occur. Storage growth measured for 72 recovered messages is sub-MB; the earlier 500-heavy storage exhaustion forecast remains an estimate scaled by message/event rows and must be checked against provider billing when available.

## 3. Provider/Service Quota Limits and 100/250/500 DAU Consumption

Assumptions: 30-day month; light = 5 messages/user/day, moderate = 20, heavy = 60. Each message produces 1 created + 2 receipt events (3 events/message, measured 16,677 events for 5,559 messages). App loop = ~7 non-auth HTTP ops/message (measured 8 before auth fix; ~7 after) plus session checks. Auth model: 12 `get-session` checks per active hour; active windows 8/12/16 h/day for light/moderate/heavy (auto-suspend after 5 min idle); DAU × 12 × active-hours × 30. DB queries ≈45/message loop (send 11 + 2 receipts×10 + sync 2 + inbox/history/auth/outbox ≈12; several are amortized; compare 55–70 mesh estimate in §2). Realtime: 1 personal channel/user; online fractions 20%/50%/100% (light/mod/heavy); 1 hint publication per online message recipient (coalesced under slack); Ably billable messages conservatively 2 per publication (in+out). Cloud usage below is **estimated**; actual provider usage is **unknown** where not reliably exposed.

DAU workload table:

| DAU | Messages/mo (light/mod/heavy) | Avg msg/s (heavy) | 10× peak msg/s (heavy) |
| --: | ----------------------------- | ----------------: | ---------------------: |
| 100 | 15,000 / 60,000 / 180,000     |              0.07 |                    0.7 |
| 250 | 37,500 / 150,000 / 450,000    |              0.17 |                    1.7 |
| 500 | 75,000 / 300,000 / 900,000    |              0.35 |                    3.5 |

Measured local capacity was 15.2–17.7 message commits/s sustained with 50–200 concurrent users; even 500 DAU heavy at 10× peak (~3.5 msg/s) is well inside that measured envelope. Provider quotas, not single-node throughput, are the binding constraint. The 60-minute soak committed **5,559 messages in 3,600 seconds = 1.544 msg/s average** (5,559 / 3,600); this is a long-window average with 35 s think time, not a peak or a capacity ceiling.

### 3.0a Model definitions and arithmetic corrections

- **DAU is not MAU.** DAU is the daily workload/concurrency basis (messages, connections, HTTP operations). MAU is monthly unique accounts counted against provider monthly-active quotas (Ably Free: **500 MAU per app**). The tables assume a recurring user base where every DAU is also a monthly active account (MAU = DAU), which is conservative for daily retention; if daily users rotate, MAU can be up to DAU × 30. At 500 DAU rotating daily, MAU can reach 15,000, exceeding the two Ably apps' combined 1,000 MAU limit. Supabase/Neon do not expose/limit MAU in this model; their limits are connections/messages/egress/compute/storage.
- **Balanced 50/50 split of 500 users = 250 users per provider.** For Ably each app gets 250 MAU, 250 connections and 250 channels at 100% online (limit 500 each → 50% reserve). For Supabase each project gets 250 concurrent connections at 100% online, which **exceeds the 200-connection/project limit** (250 > 200); two projects provide only 2 × 200 = 400 connections, less than 500 simultaneous users. Supabase alone cannot serve 500 simultaneous online users even split 50/50; NOVA gateway/Ably/another provider is required, or online concurrency must stay ≤400.
- **Message event arithmetic:** per message = 1 `message.created` + 1 `receipt.delivered` + 1 `receipt.read` = 3 events (measured 16,677 / 5,559 = 3.0). Realtime billable messages conservatively use **2 legs (in+out) per online hint publication**, and 1 publication per recipient message in the 100% online heavy case: 500 heavy = 900,000 messages/month → 1,800,000 billable messages total → 900,000 per app at 50/50 (15% of each app's 6M/month).
- **Quota scopes:** Cloudflare Workers/DO limits are **per Cloudflare account** (A and same-account staging-b share one pool); independent observer controller accounts B/C have separate pools but are not active authorities while automatic failover is paused. Neon compute/storage/transfer/branches are per project, while **account storage 20 GB is shared** across projects in that Neon account; each staging project is fixed at 0.25 CU. Supabase egress 5 GB, storage 1 GB and active-project limit 2 are **organization-wide**, while realtime connections/messages and DB size are per project. Ably limits are per app/account. R2 10 GB is per account and shared with media. NOVA RAM/disk is host-local.
- **Unknown is never zero.** Missing or stale provider samples (used=null) are recorded unknown and admission treats them as stop, so conservative placement excludes unverified providers instead of assuming headroom.

### 3.0 Combined monthly workload model (estimated)

| DAU / band | Messages/mo | Events/mo | HTTP ops/mo (incl. auth) | Auth checks/mo | DB queries/mo | Active-only storage growth (per DB if split 50/50) | With unpruned replication log (per DB) |
| ---------- | ----------: | --------: | -----------------------: | -------------: | ------------: | -------------------------------------------------: | -------------------------------------: |
| 100 light  |      15,000 |    45,000 |                  393,000 |        288,000 |       675,000 |                               0.02 GB (0.04 total) |                   0.11 GB (0.22 total) |
| 100 mod    |      60,000 |   180,000 |                  852,000 |        432,000 |     2,700,000 |                               0.09 GB (0.18 total) |                   0.43 GB (0.87 total) |
| 100 heavy  |     180,000 |   540,000 |                1,836,000 |        576,000 |     8,100,000 |                               0.27 GB (0.54 total) |                   1.30 GB (2.61 total) |
| 250 light  |      37,500 |   112,500 |                  982,500 |        720,000 |     1,687,500 |                               0.06 GB (0.11 total) |                   0.27 GB (0.54 total) |
| 250 mod    |     150,000 |   450,000 |                2,130,000 |      1,080,000 |     6,750,000 |                               0.23 GB (0.45 total) |                   1.09 GB (2.18 total) |
| 250 heavy  |     450,000 | 1,350,000 |                4,590,000 |      1,440,000 |    20,250,000 |                               0.68 GB (1.35 total) |                   3.26 GB (6.53 total) |
| 500 light  |      75,000 |   225,000 |                1,965,000 |      1,440,000 |     3,375,000 |                               0.11 GB (0.23 total) |                   0.54 GB (1.09 total) |
| 500 mod    |     300,000 |   900,000 |                4,260,000 |      2,160,000 |    13,500,000 |                               0.45 GB (0.90 total) |                   2.18 GB (4.35 total) |
| 500 heavy  |     900,000 | 2,700,000 |                9,180,000 |      2,880,000 |    40,500,000 |                               1.35 GB (2.70 total) |                  6.53 GB (13.05 total) |

Storage uses measured ~3 KB/message active rows and ~11.5 KB/message unpruned capture log (30 MB / 42,585 `replication_changes` rows local; ~720 B/row). Sign-ins add DAU×30/month (3,000 / 7,500 / 15,000), negligible versus auth checks. Average DB query rate at 500 heavy = 40.5M/2.592M s ≈ 15.6 qps; measured local stage sustained ~124 HTTP ops/s (~17.7 msg/s).

### 3.1 Ably (two free apps: `ably-clgwalamatch-1`, `ably-clgwalamatch-2`)

Each app: 500 MAU/month, 500 concurrent connections, 500 concurrent channels, 500 msg/s, 6,000,000 realtime messages/month. Treat each app independently; split users across apps.

| DAU | Online @ light/mod/heavy | MAU/app split 50/50 | Connections/app @ heavy (100% online) | Channels/app @ heavy | Billable msgs/app @ heavy (2× online pubs, split 2) | Share of 6M/app | Billable msgs/mo total (split across apps, heavy) |
| --: | ------------------------ | ------------------: | ------------------------------------: | -------------------: | --------------------------------------------------: | --------------: | ------------------------------------------------: |
| 100 | 20 / 50 / 100            |                  50 |                                    50 |                   50 |                                                180k |              3% |                                              360k |
| 250 | 50 / 125 / 250           |                 125 |                                   125 |                  125 |                                                450k |            7.5% |                                              900k |
| 500 | 100 / 250 / 500          |                 250 |                                   250 |                  250 |                                                900k |             15% |                                            1,800k |

Reserve margins (500 DAU heavy, 50/50 split): each app uses 250 MAU (50% reserve), 250 connections/channels at 100% online (50% reserve) or 125 at 50% online (75% reserve), and 900k billable messages at 100% online (15% of 6M, 85% reserve) or 450k at 50% online (7.5%, 92.5% reserve). If all 500 DAU land on one app, MAU reaches 100% (0 reserve) and 100% online connections/channels reach 500/500 (0 reserve); balanced placement is mandatory. **Binding Ably limits are 500 MAU/app and 500 concurrent connections/channels per app; two apps give 1,000 MAU / 1,000 connections only with balanced 250/250 placement.** Message quota is not binding at any modelled band.

**93% alert investigation:** Ably day stats for 2026-12-20 show `channels.opened` 1,316 (app1) and 1,305 (app2), `channels.peak` 878 and 868, while `connections.all.peak` was 1 and 2 and `channels.mean` was ~1.32. That pattern is synthetic probe traffic creating many short-lived/new channels (about 1,210 token requests/app, token refusals 5–6, messages refused 122–132 of ~1,819), not user growth. The alert reflected a transient channel count nearing/crossing the free 500-channel allowance during test probing. Final minimal realtime verification reused scoped single channels and passed on both Ably apps; current control-plane sample shows 1–2 connections and low cumulative message counts (141/1,819 on the latest samples). Mitigation: no high-volume live Ably tests, reuse channels in probes, detach/close cleanly, balance placement across both apps, and keep a 20% channel reserve alert threshold.

### 3.2 Supabase (free projects)

Observed projects: `supabase-clgwalamatch-realtime` (primary), `supabase-chatmesh-3` (project_3, private-only Broadcast), plus inactive SIH/tracker projects not used. Free limits: ~200 concurrent realtime connections/project (internal project cap 500 DB MB; org 1 GB storage, 5 GB egress, 2M realtime messages/month). Project_3 is private-only: public Broadcast denied 403; private scoped JWT (ES256) works and was verified live.

Scopes that must **not** be added across projects: egress 5 GB, storage 1 GB and active-project cap 2 are **organization-wide shared quotas** for the org owner (currently both the primary and project_3 are active; the 2-active-project limit is already reached). Only per-project realtime connections (200), realtime messages (2M/month), and project DB size (500 MB each) are per-project; the 500 MB DB is not used for canonical chat storage.

| DAU | Online @ light/mod/heavy | Connections/project if split 50/50 (heavy 100% online) | Peak realtime msgs/mo total heavy (2× pubs, 100% online) | Per-project share of 2M | Org egress estimate (text only) |
| --: | ------------------------ | -----------------------------------------------------: | -------------------------------------------------------: | ----------------------: | ------------------------------: |
| 100 | 20 / 50 / 100            |                                                     50 |                                                     360k |                      9% |                          ~27 MB |
| 250 | 50 / 125 / 250           |                                                    125 |                                                     900k |                   22.5% |                          ~68 MB |
| 500 | 100 / 250 / 500          |                                                    250 |                                                     1.8M |                     45% |                         ~135 MB |

At 500 DAU heavy 100% online, a balanced 50/50 split gives **250 connections/project — above the 200-connection/project limit (250 > 200, limit exceeded)** and 900k messages/project (45%; 55% reserve) under the conservative 2× accounting. At 50% online (250 concurrent total), split gives 125 connections/project (62.5% of 200; 37.5% reserve) and 450k messages/project (22.5%). Two Supabase projects together allow at most 400 concurrent connections (2 × 200), less than 500, so **500 simultaneous online users require NOVA gateway/Ably or another provider** even with both projects; keeping ≤80% of 500 DAU online (400 concurrent) fits at exactly 200/project with no reserve, so practical conservative cap is lower. Org egress 5 GB, storage 1 GB and the 2-active-project cap are shared across the organization (both primary and project_3 are active; other org projects do not add capacity); chat text at ~135 MB/mo is small, but actual org egress is **unknown**. Exhaustion behavior: realtime connection/Broadcast is refused (401/403/429 depending on cause); app falls back to polling and registry reassignment.

### 3.3 Neon (free projects)

Known projects: `neon-chatmesh-a2`, `neon-chatmesh-a3b` (chat-store candidates); dev/other accounts exist but are not counted as production capacity. Free limits per project: 100 CU-h/month, 1 GB storage, 5 GB public transfer, 10 branches; account 20 GB storage, 100 projects. No live Neon workload was run this pass; cloud compute usage is **unknown**.

Scopes: per-project 100 CU-h/month, 1 GB storage, 5 GB public transfer, 10 branches; **account storage 20 GB is shared** across all projects (do not sum 1 GB limits as separate account pools). Two active chat-store projects (`a2`, `a3b`); dev/other projects not counted as capacity.

**Storage growth and exhaustion (per project, traffic split 50/50; estimated):**

| DAU / band | Active-only/project/mo | Time to 1 GB (active only) | Time to 0.75 GB reserve (active only) | With unpruned log/project/mo | Time to 1 GB (unpruned) |
| ---------- | ---------------------: | -------------------------- | ------------------------------------- | ---------------------------: | ----------------------- |
| 100 light  |                0.02 GB | >12 months                 | >12 months                            |                      0.11 GB | ~9.1 months             |
| 100 mod    |                0.09 GB | ~11 months                 | ~8.3 months                           |                      0.43 GB | ~2.3 months             |
| 100 heavy  |                0.27 GB | ~3.7 months                | ~2.8 months                           |                      1.30 GB | <1 month (~23 days)     |
| 250 light  |                0.06 GB | ~16 months                 | >12 months                            |                      0.27 GB | ~3.7 months             |
| 250 mod    |                0.23 GB | ~4.4 months                | ~3.3 months                           |                      1.09 GB | <1 month (~28 days)     |
| 250 heavy  |                0.68 GB | ~1.5 months                | ~33 days                              |                      3.26 GB | <1 month (~9 days)      |
| 500 light  |                0.11 GB | ~9 months                  | ~6.8 months                           |                      0.54 GB | ~1.9 months             |
| 500 mod    |                0.45 GB | ~2.2 months                | ~50 days                              |                      2.18 GB | <1 month (~14 days)     |
| 500 heavy  |                1.35 GB | <1 month (~22 days)        | ~17 days                              |                      6.53 GB | <1 month (~5 days)      |

Storage uses measured ~3 KB/message active rows and ~11.5 KB/message unpruned capture log. Measured evidence: NOVA DB 20 MB total for 950 messages/1,050 events/1,033 outbox rows (messages 712 kB, events 720 kB, outbox 856 kB ≈ 2.4 KB/message); local `cwm_final` messages 1.65 MB/2,672 rows (~617 B/row), events 3.57 MB/8,022 (~445 B/row), outbox 4.45 MB/5,997 (~742 B/row), and `replication_changes` 30 MB/42,585 rows (~720 B/row) — the unpruned capture log is the largest storage term and must be pruned after target ack. **500 DAU heavy exceeds free project storage within one month even with active-only rows**; free Neon is not sufficient for 500 heavy without more storage/partition expansion or paid plan.

**Compute-active duration/exhaustion (per project; estimated, actual CU usage unknown):** Active window 8/12/16 h/day (light/mod/heavy, kept awake by request cadence; 5-minute auto-suspend), average CU 0.25 at 100 DAU, 0.35 at 250, 0.50 at 500; two projects assumed awake together while traffic is split.

| DAU / band | Project hours/mo | Avg CU | CU-h/project/mo | % of 100 CU-h | Reserve status (75 CU-h usable with 25%) | Exhaustion forecast (at 100 CU-h)                        |
| ---------- | ---------------: | -----: | --------------: | ------------: | ---------------------------------------- | -------------------------------------------------------- |
| 100 light  |              240 |   0.25 |              60 |           60% | 15 CU-h spare reserve (20%)              | none                                                     |
| 100 mod    |              360 |   0.25 |              90 |           90% | reserve breached (usable 75)             | ~day 33 (not in month at 0.25; at 0.3 CU = 108 → day 28) |
| 100 heavy  |              480 |   0.25 |             120 |          120% | breached                                 | ~day 25                                                  |
| 250 light  |              240 |   0.25 |              60 |           60% | OK                                       | none                                                     |
| 250 mod    |              360 |   0.35 |             126 |          126% | breached                                 | ~day 24                                                  |
| 250 heavy  |              480 |   0.35 |             168 |          168% | breached                                 | ~day 18                                                  |
| 500 light  |              240 |   0.25 |              60 |           60% | OK                                       | none                                                     |
| 500 mod    |              360 |   0.50 |             180 |          180% | breached                                 | ~day 17                                                  |
| 500 heavy  |              480 |   0.50 |             240 |          240% | breached                                 | ~day 12–13                                               |

If only one project is awake at a time, use its full DAU load with same hours/CU proportional (not lower hours); splitting traffic across both does not reduce project-hours when both are awake. Actual CU usage depends on query volume and awake hours — **unknown** without live activity. Exhaustion stops compute/writes until quota reset/upgrade; admission treats unknown/exhausted as unavailable and stops assigning new conversations. Prior Phase 4C observed ~315 s idle suspend; not re-measured under final code.

### 3.4 Cloudflare Workers + Durable Objects

**Shared account scope:** Workers A (`chatmesh-control-plane-staging`) and B (`chatmesh-control-plane-staging-b`) are both deployed under the same `jc-bose.workers.dev` Cloudflare account and therefore **share one free quota**, not two. Independent staging controllers `chatmesh-control-b` (`e21b0193adf8fc1dec73409f7fd03f53`) and `chatmesh-control-c` (`ef220f36ca07dc20ac8f8ed072977d81`) are deployed on separate Cloudflare accounts and each has its own account quota. In the current staging authority, A is the single authoritative controller; same-account B is explicitly not independent; independent B/C run as observers with automatic promotion paused (`409 AUTHORITY_CHANGES_PAUSED_REQUIRES_FENCED_RECOVERY`), so observer accounts do not add active authoritative capacity until fenced promotion is enabled. Free account limits (recorded 2026-12-21): 100k Worker requests/day, 100k DO requests/day, 5M DO SQLite rows read/day, 100k rows written/day, 13,000 GB-s DO duration/day, 5 GB SQLite storage per account. Actual account usage is **unknown** (28/34 quota samples unknown); counts above use only the active A account pool.

Control-plane traffic is placement/authority snapshots and signed epoch operations, not per-message. Model 20 Worker+DO requests per DAU/day (auth/placement/open/cached refresh; status/observer overhead negligible):

| DAU | Worker requests/day (shared account) | % of 100k/day | DO requests/day (shared) | % of 100k/day | DO rows read/day @20/req | % of 5M/day | Reserve |
| --: | -----------------------------------: | ------------- | -----------------------: | ------------- | -----------------------: | ----------- | ------- |
| 100 |                                2,000 | 2%            |                    2,000 | 2%            |                   40,000 | 0.8%        | 98%     |
| 250 |                                5,000 | 5%            |                    5,000 | 5%            |                  100,000 | 2%          | 95%     |
| 500 |                               10,000 | 10%           |                   10,000 | 10%           |                  200,000 | 4%          | 90%     |

DO writes (placement/epoch changes, not messages) estimated ~1,000/day at 500 DAU (1% of 100k/day); DO duration <0.5% of 13,000 GB-s/day; SQLite control state <100 MB of 5 GB. Even 50 requests/DAU/day at 500 DAU (25k/day) stays at 25%. **500 DAU heavy chat is not routed to control plane per message**; if future design did, 900k msgs/mo ≈30k/day would add ~30% of the shared account quota. Exhaustion returns 429/5xx from Worker/DO; app falls back to another signed controller or cached placement with epoch fencing. **Controller snapshot (final activation staging):** A authoritative primary (`chatmesh-control-plane-staging`), lease renewed within TTL; same-account staging-b not independent; independent env2 `chatmesh-control-b` and env3 `chatmesh-control-c` deployed as observers; automatic failover paused and requires fenced recovery before any authority change. Observer mode is not automatic failover and does not multiply active quota.

### 3.5 R2 and backups

Free R2 account: 10 GB storage (shared with profile/media bucket; operation limits not collected → **unknown**). Measured encrypted backup compression ~2.8% (565,623 bytes encrypted for 9,096 rows / ~20 MB raw NOVA DB); checkpoint/manifests are tiny (~few KB; 60 backup runs recorded: daily + checkpoints + restore tests).

**Backup/retention estimate (daily full encrypted backup, active-only DB growth):**

| DAU / band | Month-end raw DB | Compressed backup size | 7-day rotation peak | 30 unrotated copies (rough cumulative) |
| ---------- | ---------------: | ---------------------: | ------------------: | -------------------------------------: |
| 100 light  |          0.04 GB |                ~1.1 MB |               ~8 MB |                                 ~17 MB |
| 100 heavy  |          0.54 GB |                 ~15 MB |             ~106 MB |                                ~233 MB |
| 250 heavy  |          1.35 GB |                 ~38 MB |             ~265 MB |                                ~583 MB |
| 500 heavy  |          2.70 GB |                 ~76 MB |             ~530 MB |                               ~1.17 GB |

With unpruned replication log at 500 heavy (13.05 GB/mo raw), compressed month-end ~365 MB, 7-day peak ~2.55 GB and 30 unrotated copies ~5.66 GB — already >50% of the 10 GB R2 account before media. Therefore **prune replication capture after target ack and rotate backups**; actual R2 growth is **unknown** until a longer staging period. Offsite restore drill passed with 5,258 ms RTO / 22,466 ms RPO on a fixture (no zero-loss claim).

**Pending outbox/hint retention (post-fix):** pending hints ≤1 per recipient with pending work ≈ DAU rows (~1 KB each; <1 MB at 500 DAU); published hints retained 7 days worst-case 1 online hint/message: 500 heavy 7/30 × 900k = 210k rows × ~0.75 KB ≈ 158 MB plus delivery rows ~40 MB ≈ 200 MB peak before maintenance prune. If the maintenance cron does not run, published hints accumulate linearly; 500 heavy month ≈ 900k × 0.75 KB ≈ 675 MB before prune. Pre-fix pending backlog grew +10,005 rows in 1 h for 50 offline users without bound; post-fix measured 2,000 messages → 1 hint.

### 3.6 NOVA laptop workload capacity

- **Verified envelope:** 50 concurrent distinct users, 400 HTTP operations, 0 429/5xx, p95 2,720 ms, 4.47 msg commits/s, available memory 2,474 → min 2,301 → 2,388 MiB, swap 0, temp 38–40 °C, auto-stop guard not triggered. At final 0021 deploy available memory was 2,467 MiB, swap 0 B, ZRAM 676 KiB unchanged.
- **Hardware:** 3.3 GiB RAM laptop, loopback Postgres + API + gateway + agents on one host. It runs staging/recovery roles only; it is **not** a production capacity pool for 100/250/500 DAU. Keep concurrent staging load ≤50 users and no long heavy soak; 500 DAU heavy (≈3.5 msg/s at 10× peak) is not validated on NOVA even though the gateway plan cap is 750 connections. Disk/DB storage on NOVA also shares the laptop filesystem; check free disk before any larger staging dataset.

## 4. Unknowns (Explicitly Not Zero)

- Cloud provider **used/remaining** values: 28 of 34 latest quota samples in `.secrets/capacity-inputs.json` have `used: null, unknown: true` (Neon compute/storage, Supabase connections/messages/MAU/egress/storage, Ably MAU, Cloudflare usage, R2 storage/ops). Only Ably daily stats and Supabase capacity-derived connection limits were measured.
- NOVA replication target lag in single-DB staging (`null`); multi-node replication not enabled. Cloudflare A/B authority snapshot shows both standby, leases inactive; no live multi-controller failover.
- Actual live Neon compute consumption/idle suspend was **re-measured after the distributed drill** (see §2.1): both endpoints idle; 540 s/466 s observed to suspend; 2 wake-ups each; provider project fields compute_time 2,702 s / 2,494 s. Billing-level monthly CU-hour totals remain unknown (`consumption_history` 404); storage fields read 0 but are not a billing statement. Realtime admission now uses conservative local-allocation estimates for Ably concurrent dimensions and Supabase (because current-usage APIs are unavailable); those are labelled `estimate` and are not provider usage measurements. The fixed quota bundle is deployed on NOVA at commit `ba1218c` (§6).
- Live monthly billing counters for Ably/Supabase/Cloudflare/R2 were not queried; plan limits come from vendor limits recorded 2026-12-21. Cloudflare A and B share one account quota; Supabase org egress/storage/2-active-project quotas are shared across projects.
- Physical Android device capacity, browser memory beyond the E2E check, and 24-hour soak are not measured (60-minute soak only). NOVA optional outbox dispatch is deferred by host memory policy (`defer_optional_jobs=true`).

## 5. Reserve/Exhaustion Summary

- Keep ≥20% free reserve on every provider dimension; admission treats unknown as unavailable capacity, not infinite. Measured Neon behavior (§2.1): idle costs 0 CU and autosuspend occurs roughly 8–9 min after last activity; budget 0.25 CU-h per awake hour, so free 100 CU-h/project ≈ 400 awake hours/month before the 25% reserve (≈300 usable awake hours). Continuous 24/7 activity still costs ≈180 CU-h/month/project (above free quota); bursty traffic with ≥9 min gaps is cheaper than earlier worst-case forecasts. Warnings: 100 DAU moderate/heavy and 250/500 moderate/heavy breach Neon 25% reserve or 100 CU-h quota on estimated continuous awake windows; 500 heavy exceeds Neon 1 GB project storage in <1 month (active-only) and must be pruned/expanded.
- Outbox/auth: after fix, offline pending hints ≤1/recipient; published hints pruned after 7 days. Run maintenance on schedule and alert if pending >DAU or published rows >7-day bound. Auth checks now ≤12/hour/user; production limit 100/60 s per IP+path stays; shared-IP sign-in 10/min remains a risk for campus NAT bursts — monitor 429s rather than weakening limits.
- Ably: 500 DAU heavy needs 50/50 split across two apps (50% MAU reserve; 85% message reserve at 100% online; 50% connection/channel reserve). Enforce channel hygiene and alert at 20% free channel threshold (synthetic peak 878/868 vs 500 caused the 93% alert; steady state ~1–2).
- Supabase: split across both active projects; 500 DAU heavy 100% online uses 125/200 connections and 900k/2M messages per project (37.5%/55% reserve); unsplit 500 simultaneous exceeds 200/project. Shared org egress 5 GB/storage 1 GB/2-active-project cap are already tight/shared; no third active project under this owner.
- Cloudflare: A and B share one 100k/day Worker/DO account quota; model uses 10% at 500 DAU (90% reserve). Do not assume A+B double quota; C undeployed. Observer/fenced-only is not automatic failover.
- R2: 10 GB shared with media; rotate daily backups (7 copies ≈530 MB at 500 heavy active-only) and keep unpruned replication log off backups to avoid >50% consumption; actual R2 usage unknown.
- NOVA: 3.3 GiB RAM laptop serves bounded ≤50-concurrent staging only (verified); not production-sized for 500 DAU. Outbox dispatch currently deferred by memory policy.

## 6. Release Candidate Final Capacity Addendum (2026-12-22)

Branch `feat/chatmesh`; latest runtime commit `ba1218c` (deploy `build_id=dDfi4yL8Qs352prRjTRIT`; API `server.js` sha256 `9f75b0818a9f28dc5bb9b957e0c9b2624f144840ac8a853df8aed7c54c721165`; quota collector sha256 `877adde8057482b5bc004db72c8b5b5f3e97f2598a36d98fcdb19bd24b17d330`); production untouched; extra spend ₹0. Evidence: `.secrets/rc-provider-admission.json` (all PASS), `.secrets/rc-browser-realtime-evidence.json`, `.secrets/rc-livekit-media.json`, `.secrets/rc-r2-auth.json`, `.secrets/rc-release-rehearsal.json`, `.secrets/rc-token-renewal-evidence.json`, `.secrets/rc-google-oauth.json`. Earlier §1–§5 measurements remain valid; this section supersedes only their readiness statements.

### 6.1 Definitions

- **DAU:** distinct signed-in users active in a day; basis for messages, HTTP, database and call workload.
- **MAU:** monthly unique accounts counted against provider monthly-active quotas (Ably Free: 500 MAU/app). Tables assume MAU = DAU (conservative daily retention); if users rotate daily, MAU can approach 30 × DAU, so a 50 DAU closed beta must stay within a fixed invite cohort of ≤500 MAU or rotate slowly and keep Ably balanced across both apps.
- **Concurrent users:** simultaneously online realtime sessions; basis for provider connections/channels and host memory. Online fraction model remains light/mod/heavy = 20%/50%/100% of DAU.
- **Bands:** light 5, moderate 20, heavy 60 messages/user/day; 30-day month; 3 events/message; 1 personal channel/user; 2 realtime legs per online publication; 10× peak factor.
- **Unknown is never zero.** Missing provider usage stays `null` and admission treats it as stop; estimates are labelled `estimate`.

### 6.2 DAU workload: 50 / 100 / 250 / 500

| DAU | Messages/mo (light/mod/heavy) | Events/mo (light/mod/heavy) | Avg msg/s heavy | 10× peak msg/s heavy | HTTP ops/mo heavy | DB queries/mo heavy | Active-only DB growth/mo (per DB at 50/50 split) | With unpruned log/mo (per DB, 50/50) |
| --: | ----------------------------- | --------------------------- | --------------: | -------------------: | ----------------: | ------------------: | -----------------------------------------------: | -----------------------------------: |
|  50 | 7,500 / 30,000 / 90,000       | 22,500 / 90,000 / 270,000   |           0.035 |                 0.35 |           918,000 |           4,050,000 |                          0.01 / 0.045 / 0.135 GB |              0.055 / 0.215 / 0.65 GB |
| 100 | 15,000 / 60,000 / 180,000     | 45,000 / 180,000 / 540,000  |           0.069 |                 0.69 |         1,836,000 |           8,100,000 |                            0.02 / 0.09 / 0.27 GB |                0.11 / 0.43 / 1.30 GB |
| 250 | 37,500 / 150,000 / 450,000    | 112,500 / 450,000 / 1.35M   |           0.174 |                 1.74 |         4,590,000 |          20,250,000 |                            0.06 / 0.23 / 0.68 GB |                0.27 / 1.09 / 3.26 GB |
| 500 | 75,000 / 300,000 / 900,000    | 225,000 / 900,000 / 2.70M   |           0.347 |                 3.47 |         9,180,000 |          40,500,000 |                            0.11 / 0.45 / 1.35 GB |                0.54 / 2.18 / 6.53 GB |

Measured local single-node throughput was 15.2–17.7 message commits/s and 124 HTTP ops/s; the 50 DAU heavy 10× peak (0.35 msg/s) is far below it. Provider quotas and disk I/O, not app throughput, bind capacity.

### 6.3 Concurrency: 50 / 100 / 200 / 500 simultaneous users

| Concurrent users (split 50/50) | Local measured HTTP result                         | Ably connections & channels per app (limit 500) |     Supabase connections per project (limit 200) |                                NOVA gateway connections (plan 750, not production-sized) |
| ------------------------------ | -------------------------------------------------- | ----------------------------------------------: | -----------------------------------------------: | ---------------------------------------------------------------------------------------: |
| 50                             | 1,200/1,200 OK, 0 429/5xx; 15.20 msg/s, p95 542 ms |                       25 (5% used, 95% reserve) |                   25 (12.5% used, 87.5% reserve) | 50 — bounded staging smoke PASS (400/400 OK, p95 2.72 s, available RAM ≥2.3 GiB, swap 0) |
| 100                            | 1,600/1,600 OK; 16.99 msg/s, p95 974 ms            |                           50 (10%, 90% reserve) |                            50 (25%, 75% reserve) |                                                              100 — not validated on NOVA |
| 200                            | 1,600/1,600 OK; 17.71 msg/s, p95 1,997 ms          |                          100 (20%, 80% reserve) |                           100 (50%, 50% reserve) |                                                              200 — not validated on NOVA |
| 500                            | 4,000/4,000 OK; 15.47 msg/s, p95 5,996 ms          |                          250 (50%, 50% reserve) | **250 > 200 limit — EXCEEDS project cap (125%)** | 500 — plan allows 750 connections but host is a 3.3 GiB laptop; not production-validated |

Unsplit (all users on one provider): Ably single app fits up to 500 concurrent at 100% with zero reserve, so balanced placement is mandatory; two Supabase projects together cap at 400 concurrent, so NOVA gateway/Ably or lower concurrency is mandatory above 400.

### 6.4 Provider limits and status (RC verified 2026-12-22)

| Provider / node                                                             | Verified free limit                                                                                                                                                      | Current/estimated usage                                                                                                                                                                                                                                         | RC status and verification                                                                                                                                                                                 |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ably app 1 (`ably-clgwalamatch-1`)                                          | 500 MAU/mo, 500 concurrent connections, 500 concurrent channels, 500 msg/s, 6M messages/mo                                                                               | MAU 3/500; connections 1–2 measured; local-budget estimate 25/500 after RC runs; monthly messages low (<2k/6M)                                                                                                                                                  | Healthy, admission allow; live browser publish/deliver PASS; limits unknown fields kept null                                                                                                               |
| Ably app 2 (`ably-clgwalamatch-2`)                                          | same as app 1                                                                                                                                                            | MAU 3/500; connections ~2 measured; estimate 25/500; messages <2k/6M                                                                                                                                                                                            | Healthy, admission allow; live browser publish/deliver PASS                                                                                                                                                |
| Supabase primary (`supabase-clgwalamatch-realtime`)                         | 200 concurrent connections/project, 2M realtime messages/mo/project; org shared 5 GB egress, 1 GB storage, max 2 active projects                                         | Connection estimate 10/200 (5%); monthly messages local estimate low; org egress/storage **unknown**                                                                                                                                                            | `ACTIVE_HEALTHY`, admission allow via conservative estimate; live browser PASS                                                                                                                             |
| Supabase project 3 (`supabase-chatmesh-3`)                                  | same per-project limits; private-only Broadcast (public denied 403 by design)                                                                                            | Connection estimate 10/200 (5%); monthly messages low; org quotas shared                                                                                                                                                                                        | `ACTIVE_HEALTHY`, admission allow; live private Broadcast + ES256 PASS                                                                                                                                     |
| Neon A2 / A3B (`neon-chatmesh-a2`, `neon-chatmesh-a3b`)                     | 100 CU-h/mo, 1 GB storage/project, 5 GB public transfer, 10 branches/project; account 20 GB shared                                                                       | Dashboard compute measured: A2 0.7506 CU-h, A3B 0.6928 CU-h; storage 0.25 GB is a labelled estimate (API storage fields missing/zero); JSON key is `ownerApproved`                                                                                              | Healthy; monthly CU-h still not billing-verified; staging mesh candidates; not counted as extra capacity beyond the registered nodes                                                                       |
| Other Neon (`dev`, `ymca`, `renu`) and inactive Supabase (`sih`, `tracker`) | —                                                                                                                                                                        | Dev dashboard compute 0.1794 CU-h; `ymca` dashboard 0.7042 CU-h; `renu`/`ymca` `ownerApproved=false` and unverified; inactive Supabase `new`, unapproved, estimated MAU 2500                                                                                    | Not counted as extra capacity                                                                                                                                                                              |
| Cloudflare Workers + DO (A, B, C)                                           | 100k Worker + 100k DO requests/day per account; 5M rows read/day; A/B/C on three separate accounts                                                                       | Usage **unknown**; model 20 req/DAU/day → 50 DAU = 1,000/day (1%)                                                                                                                                                                                               | A/B/C deployed with updated worker/authority-core, primary key and labels; live converged epoch 7/version 40, authority B; manual fenced recovery verified; **no automatic failover**; not active capacity |
| R2 (`cwm-profile-media`)                                                    | 10 GB storage shared with media/backups; operation limits unknown                                                                                                        | Usage **unknown**; auth verified: unauth 401, signed PUT 200, outsider 404, signed GET/DELETE PASS, deletion job 7/7; main daily prefix stale (2026-12-20, 4,605 bytes), newest daily under `backups/chatmesh/laptop-staging/daily/2026-12-22/` (835,827 bytes) | Healthy; backups encrypted; actual growth unknown; offsite main daily RPO not acceptable                                                                                                                   |
| LiveKit (`livekit`, `livekit-2`)                                            | Free: 5,000 WebRTC participant minutes/month, 100 concurrent participants, 50 GB downstream/month; hard cap, shared across all free projects of the user, resets monthly | No sustained calls measured; calls capped by shared 5,000 participant-minute monthly allowance                                                                                                                                                                  | Both projects fake-device WebRTC PASS (2 Chrome participants, remote audio/video, mute/camera toggles, isolation/cleanup); **physical devices not tested**                                                 |
| NOVA gateway (`laptop-ws-gateway`)                                          | Plan 750 connections; host 3.3 GiB RAM laptop                                                                                                                            | 0 steady connections; 50-concurrent bounded staging verified; registry state `warning` (eligible only when telemetry has `deferOptionalJobs=false`); outbox dispatch deferred by host memory policy during high I/O                                             | Staging/recovery only; **not production capacity**; storage diagnostic shows SATA/controller faults, so NOVA is excluded as sole authoritative database/backup                                             |
| Google OAuth                                                                | —                                                                                                                                                                        | Initiation verified: staging 200 → `accounts.google.com/o/oauth2/v2/auth` with correct `redirect_uri`, state, client_id, code challenge; migration rehearsal preserved Google accounts/profiles                                                                 | End-to-end Google consent callback not completed with a real Google account in RC automation                                                                                                               |

### 6.5 Neon storage/compute at 50 DAU and bands

Per-project estimates at 50/50 split; 50 DAU compute uses the same conservative 0.25 CU assumption as 100 DAU. Actual cloud CU/storage remains unknown.

| 50 DAU band | Active-only/project/mo | Time to 0.75 GB reserve | Time to 1 GB | With unpruned log/project/mo | Time to 1 GB (unpruned) | CU-h/project/mo (0.25 CU) |                     % of 100 CU-h |
| ----------- | ---------------------: | ----------------------- | ------------ | ---------------------------: | ----------------------- | ------------------------: | --------------------------------: |
| light       |                0.01 GB | >12 months              | >12 months   |                     0.055 GB | ~18 months              |                        60 |                               60% |
| moderate    |               0.045 GB | ~16 months              | ~22 months   |                     0.215 GB | ~4.7 months             |                        90 | 90% (reserve breached; 75 usable) |
| heavy       |               0.135 GB | ~5.6 months             | ~7.4 months  |                      0.65 GB | ~1.5 months             |                       120 |                    120% (~day 25) |

At 50 heavy, free Neon storage is comfortable only with replication log pruning; continuous awake compute still exceeds the 25% reserve and breaches 100 CU-h around day 25. Keep beta usage bursty and monitor `provider_usage_samples`.

### 6.6 Realtime messages and Cloudflare requests

- **Ably billable messages (heavy, 100% online, 2 legs/pub, 50/50 split):** 50 DAU = 90k/mo/app (1.5% of 6M; 180k total); 100 = 180k/app (3%); 250 = 450k/app (7.5%); 500 = 900k/app (15%). Supabase realtime messages (2M/project/mo, 50/50 split): 50 heavy = 90k/project (4.5%); 100 = 180k (9%); 250 = 450k (22.5%); 500 = 900k (45%).
- **Cloudflare Worker + DO requests/day (shared account, 20 req/DAU/day):** 50 DAU = 1,000 (1%); 100 = 2,000 (2%); 250 = 5,000 (5%); 500 = 10,000 (10%). DO rows read at 20/request: 20k / 40k / 100k / 200k of 5M/day (0.4%/0.8%/2%/4%). DO writes/duration/SQLite state remain <1% at 500 DAU. Actual usage unknown.

### 6.7 R2 backups and media

10 GB R2 is shared by encrypted backups, profile media and message media; actual usage is unknown.

| DAU / band | Month-end raw DB (active-only) | Compressed daily backup (~2.8%) | 7-day rotation peak | 30 unrotated copies (approx) | Media model at 1 MB/DAU/month |
| ---------- | -----------------------------: | ------------------------------: | ------------------: | ---------------------------: | ----------------------------: |
| 50 light   |                        0.02 GB |                         ~0.6 MB |               ~4 MB |                        ~9 MB |                    0.05 GB/mo |
| 50 heavy   |                        0.27 GB |                         ~7.6 MB |              ~53 MB |                      ~117 MB |                    0.05 GB/mo |
| 100 heavy  |                        0.54 GB |                          ~15 MB |             ~106 MB |                      ~233 MB |                    0.10 GB/mo |
| 250 heavy  |                        1.35 GB |                          ~38 MB |             ~265 MB |                      ~583 MB |                    0.25 GB/mo |
| 500 heavy  |                        2.70 GB |                          ~76 MB |             ~530 MB |                     ~1.17 GB |                    0.50 GB/mo |

Keep 7-day rotation plus daily backups; prune `replication_changes` after ack; media storage is not yet measured, so cap uploads and monitor R2. Offsite restore drill: 5,258 ms RTO, 22,466 ms RPO on fixture (no zero-loss claim); RC migration/backup rehearsal restored 28 rows/15 tables with 0 mismatches and preserved Google accounts, profiles, matches, history, R2 and LiveKit data. Final gate restore re-run (`.secrets/final-restore-verify.json`, passed): streaming CWM2 synthetic 60,622 rows, 68 backup tables / 18 restored tables, 14/14 checksums, 0 mismatches, backup 4,340 ms, restore 23,650 ms, schema 23→23; actual offsite 9,096 rows/14 checksums; R2 daily 13,684 rows/25 tables/14 checksums, schema 22→23. The R2 main daily prefix remains stale (2026-12-20 4,605-byte artifact), so offsite main daily RPO is not acceptable yet.

### 6.8 LiveKit participant-minutes model (1:1 voice/video calls)

ChatMesh calls are 1:1: two participants per call. A call of M minutes consumes 2 × M participant-minutes regardless of audio/video. LiveKit Free limits confirmed 2026-12-22: **5,000 WebRTC participant minutes/month, 100 concurrent participants, 50 GB downstream/month**, hard cap, shared across all free projects of the user and reset monthly. Because the two configured projects share one free allowance, the combined budget is 5,000 participant-minutes/month = 2,500 call-minutes/month for 1:1 calls, not 10,000.

| Model                                                    | 50 DAU | 100 DAU | 250 DAU | 500 DAU |
| -------------------------------------------------------- | -----: | ------: | ------: | ------: |
| Low: 10% DAU/day × 5 min calls (2 participants, 30 days) |  1,500 |   3,000 |   7,500 |  15,000 |
| Base: 20% DAU/day × 5 min                                |  3,000 |   6,000 |  15,000 |  30,000 |
| Heavy: 30% DAU/day × 10 min                              |  9,000 |  18,000 |  45,000 |  90,000 |

Against the shared 5,000 participant-minute monthly cap: the low model fits at 50 DAU (1,500) and 100 DAU (3,000); base 50 DAU (3,000) fits; base 100 DAU (6,000) and heavy 50 DAU (9,000) exceed the cap. Calls in closed beta must be capped, monitored and disabled if the shared allowance approaches exhaustion. Fake-device WebRTC passed on both projects; physical-device media is unverified.

### 6.9 NOVA resources

3.3 GiB RAM laptop running loopback Postgres, API, gateway, agents and workers. Bounded 50-concurrent smoke passed (400/400 OK, p95 2,720 ms, available memory 2,474→min 2,301→2,388 MiB, swap 0, temp 38–40 °C). The host also showed `ata1` SATA write timeouts and a link hard reset during the RC browser run, stalling a Postgres commit for 37 seconds and causing a 30-second statement timeout; this is hardware/IO evidence that NOVA is staging/recovery only and not production-sized. Do not change OS/memory/swap/SMART settings per constraints.

### 6.10 Safe closed-beta capacity and guardrails

**Recommended closed-beta envelope: ≤50 DAU, ≤50 concurrent online users, ≤500 MAU (fixed invite cohort), balanced placement across Ably apps 1/2 and Supabase primary/project 3.** At this envelope heavy usage is 90,000 messages/month, 270,000 events, 459,000 HTTP ops, 4.05M DB queries (~0.035 msg/s average, 0.35 msg/s at 10× peak), 25 connections/channels per Ably app (5%), 25 connections/project Supabase (12.5%), 1,000 Cloudflare Worker+DO requests/day (1%), ≤0.135 GB/project/month Neon active growth (~0.65 GB unpruned), and backups <~53 MB at 7-day rotation. Guardrails:

1. Invite-only cohort; if beta exceeds ~50 concurrent or ~50 DAU, re-measure before raising; never exceed 400 concurrent in total (Supabase 2 × 200) and never exceed 500 MAU per Ably app.
2. Keep Ably placement balanced; keep channel hygiene (reuse scoped channels, alert at 20% free channels/connections).
3. Monitor Neon CU-hours and storage per project (compute reserve is tight at continuous 50 heavy); prune replication log after ack; keep Neon unknown values as stop for admission until measured.
4. Monitor R2 shared 10 GB (backups + media + deletion jobs), Supabase org 5 GB egress / 1 GB storage, Cloudflare shared 100k/day, and NOVA free disk/`ata1` errors.
5. Keep maintenance running (collector cleans expired reservations/stale sessions and prunes hints). Alert on 429/5xx, pending hints > DAU, login 429 bursts from shared NAT.
6. Restrict/observe calls until LiveKit free participant-minute limits are confirmed; media uploads capped and reviewed.
7. Physical Android remains unverified; treat mobile web Chromium as the only tested mobile client.

### 6.11 Remaining blockers and rollback (final gate update 2026-12-23)

- **Production NO-GO:** multi-node DatabaseMesh driver/transfer/fencing is staging-verified (cloud-only acceptance 8/8 checks; live A→B transfer and recovery with 102 contiguous rows) but automatic failover does not exist (manual fenced recovery only); NOVA storage diagnostic shows SATA/controller/cable/power faults (SMART PASSED, sector counters 0, UDMA_CRC 33, Command_Timeout 618, G-Sense 22300, 10 ATA resets, 26 Emask, 111 `WRITE FPDMA QUEUED`, commit stalls 37,206 ms + 751/853 ms) and NOVA is excluded as sole authoritative/backup; free Neon compute/storage cannot support 250/500 heavy continuously; R2 10 GB shared with unknown media usage and the main daily backup prefix is stale (2026-12-20, 4,605 bytes); LiveKit Free calls are capped at 5,000 participant minutes/month shared; physical Android unverified; live Google OAuth consent callback unverified; production-sized restore is synthetic (60,622 rows, 14/14 checksums, 0 mismatches), not the live production dataset; actual billing-level cloud counters remain unknown.
- **Closed-beta GO (limited), cloud-only operating mode only:** only within the §6.10 envelope with guardrails; host app/API and authoritative data on the cloud path; do not use NOVA as the sole authoritative database or backup. Accept non-zero RPO, the LiveKit 5,000 participant-minute monthly cap, and pending Android/OAuth verification.
- **Rollback (final runtime):** NOVA staging rollback directory `/var/lib/chatmesh/rollback/release-20261222T195447Z` holds the previous `bin/chatmesh-quota.mjs`, `bin/chatmesh-outbox-worker.mjs`, `bin/laptop-gateway.mjs`, `api/server.js` and `.next`; earlier `rc3-20261222T181813Z` is also present. Restore those files, `systemctl restart chatmesh-api chatmesh-gateway chatmesh-outbox-worker`, rerun `systemctl start chatmesh-quota.service`, then check `/api/healthz`, `/api/readyz`, gateway health and quota samples. Production rollback follows `docs/chatmesh/production-deployment-rollback-runbook.md`: keep flags off, stop traffic, restore the pre-deploy backup to a fresh DB and repoint `DATABASE_URL` (additive schema is compatible).

### 6.12 Final release-engineering gate capacity update (2026-12-23)

Runtime build `dmicBYTq8UZEEHeC9UxXn`, source commit `d24d33c602c0475d3cbbb0566e941e426607e902`; production untouched; extra spend ₹0. Evidence: `.secrets/final-capacity-forecast.json`, `.secrets/final-registry-live.json`, `.secrets/final-quota-collector.out`, `.secrets/final-provider-inventory.json`.

- **Official Free limits confirmed:** Neon Free 100 projects, 10 branches/project, 100 CU-h/project/month, 1 GB/project storage (20 GB total account), 5 GB public transfer/project/month, fixed scale-to-zero after 5 min inactivity, autoscale up to 2 CU. LiveKit Free 5,000 WebRTC participant minutes/month, 100 concurrent participants, 50 GB downstream/month, hard cap and shared across all free projects of the user, resets monthly.
- **Measured dashboard compute (not billing-level):** Neon A2 0.7506 CU-h, A3B 0.6928 CU-h, dev 0.1794 CU-h; JSON key is `ownerApproved`; storage 0.25 GB is a labelled estimate because Free API storage fields are missing/zero. Staging quota collector ran explicitly against `DATABASE_URL='postgres://chatmesh@127.0.0.1:55433/cwm'`: exit 0, 40 samples recorded; admission allow for A2/A3B and both Ably apps and both Supabase projects, warn for dev, stop for unapproved/unverified nodes.
- **18-row exhaustion forecast** (25% reserve; 75 safe CU-h/node; base storage estimate 0.25 GB):

| DAU | Workload                 |             Messages/month |    CU-h per node/month | Hard-cap exhaustion day | Safe-budget day | Storage at 30 days | Notes                                     |
| --: | ------------------------ | -------------------------: | ---------------------: | ----------------------: | --------------: | -----------------: | ----------------------------------------- |
|  10 | light / moderate / heavy |     1,500 / 6,000 / 18,000 |  12.58 / 25.17 / 37.75 |            30 / 30 / 30 |    30 / 30 / 30 |   0.2514–0.2672 GB | fits                                      |
|  25 | light / moderate / heavy |    3,750 / 15,000 / 45,000 |  31.46 / 62.92 / 94.38 |            30 / 30 / 30 |    30 / 30 / 23 |   0.2536–0.2929 GB | heavy hits emergency threshold            |
|  50 | light / moderate / heavy |    7,500 / 30,000 / 90,000 | 60.42 / 75.83 / 106.25 |            30 / 30 / 28 |    30 / 29 / 21 |   0.2572–0.3358 GB | safe bound is light/moderate up to day 29 |
| 100 | light / moderate / heavy |  15,000 / 60,000 / 180,000 | 60.83 / 76.67 / 107.50 |            30 / 30 / 27 |    30 / 29 / 20 |   0.2643–0.4217 GB | heavy storage 80%                         |
| 250 | light / moderate / heavy | 37,500 / 150,000 / 450,000 | 62.08 / 79.17 / 111.25 |            30 / 30 / 26 |    30 / 28 / 20 |   0.2858–0.6792 GB | heavy storage full day 17.5               |
| 500 | light / moderate / heavy | 75,000 / 300,000 / 900,000 | 64.17 / 83.33 / 117.50 |            30 / 30 / 25 |    30 / 27 / 19 |   0.3215–1.1083 GB | heavy storage full day 8.7                |

- **Interpretation:** at 50 heavy, one node exceeds the 100 CU-h hard cap at day 28 and the 75 CU-h safe budget at day 21; at 500 heavy, exhaustion occurs at day 25, safe budget day 19, and storage exceeds 1 GB by day 8.7. The measured dashboard CU-h for A2/A3B are well below the monthly cap for the current period, but actual billing-level monthly usage remains unknown. The closed-beta envelope (§6.10) therefore remains ≤50 DAU with mostly light/moderate use, balanced placement, and monitoring; 250/500 heavy is not supportable on Free Neon.
