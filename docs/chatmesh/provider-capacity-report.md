# Provider Capacity Report — Phase 4

Measured/verified 2026-12-21 from provider APIs and the supplied account
credentials (values are not copied into this document). All limits are the
providers' published Free-plan limits and are not pooled across accounts.

## 1. Verified account inventory

### Ably (2 accounts, 2 apps)

| Account                          | App      | Plan limit (Nov 2026)                              | Incident peak (Dec 20)                                                                            | Current state                           |
| -------------------------------- | -------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `EkSxWA` (renu8059r@gmail.com)   | `1JUWTw` | 500 connections, 500 channels, 500 MAU, 6M msgs/mo | conn 1 (opened 4), channels 878/1316, msgs 1819 (122 refused), token req 1210 ok/5 refused, MAU 3 | Healthy, registered; no connection leak |
| `1F4_Yw` (userkalihat@gmail.com) | `yldTEA` | same                                               | conn 1 (opened 3), channels 868/1305, msgs 1809 (132 refused), token req 1212 ok/6 refused, MAU 3 | Healthy, registered; no connection leak |

Notes:

- MAU (3) is distinct from concurrent connections (1).
- Channel peak >500 proves the incident was channel-count/fan-out driven, not
  connection driven. The exact alert metric behind "93%" was unavailable via
  the API; 465/500 = 93% concurrent channels is the consistent explanation.
- Both accounts are integrated via `provider_nodes` with per-node `secretRef`.
  Selection excludes a node at `stop`/`drain`/`decline`; dispatch publishes only
  through providers serving a live session.

### Neon (3 accounts, 3 projects incl. non-Chromatic ones)

Free plan: 100 projects/account, 10 branches, 100 CU-hours/project/month,
1 GB storage/project (20 GB total), 5 GB egress/project, 5 min autosuspend.
`/projects` requires `org_id`; `consumption_history` returned 404 on Free.

| Account / org                   | Project                                    | Status                                                              |
| ------------------------------- | ------------------------------------------ | ------------------------------------------------------------------- |
| `org-morning-shadow-19365029`   | `raspy-snow-14979054` (`clgwalamatch-dev`) | Healthy/registered, **candidate staging store**                     |
| `org-sweet-shape-38461797`      | none                                       | Credentials verified; **ready recovery config**, no project created |
| `org-royal-wildflower-93254553` | `wispy-cherry-04289378` (`ymca`)           | Existing other-app project, do not modify; candidate only           |

Compute-hour math (illustrative, using 0.25 CU active compute):

- 100 CU-hours ÷ 0.25 CU = 400 active hours.
- 20–30% reserve → 70–80 usable CU-hours → 280–320 active hours.
- Continuous activity (14 h/day): 400/14 ≈ 28.6 days without reserve;
  ~20–23 days with reserve. At 2 h/day: ~140–160 days.
- The old fixed 2 s outbox poll = 43,200 cycles/day if pointed at a cloud DB,
  keeping compute awake. Phase 4 replaces it with request `after()` dispatch +
  maintenance and an adaptive worker (idle backoff to 30 s) intended for the
  laptop DB or `--once` timer runs against cloud DBs.

### Supabase (3 accounts)

Free plan: 2 projects/org, 500 MB DB, 5 GB egress, 200 realtime concurrent
users, public broadcast available but **not used** for private chat.

| Account | Org                               | Project                                 | Status                                                      |
| ------- | --------------------------------- | --------------------------------------- | ----------------------------------------------------------- |
| 1       | `rzdwogpworclkketapkr`            | `rcownrxpzykopkqksegw` (`clgwalamatch`) | `ACTIVE_HEALTHY`; `max_concurrent_users` 200                |
| 2       | `rzdwogpworclkketapkr` (same org) | `mkqzkschlajjfhyivrkd` (SIH)            | Restored to `ACTIVE_HEALTHY`                                |
| 3       | `uvtwnqsnkgavmxizexop`            | none                                    | 0 projects; org-level Free 2-project cap may block creation |

Limitation: the Management API does not expose the project JWT secret
(`secret_jwt_template` only). Private channels need `CHAT_SUPABASE_JWT_SECRET`;
until set, Supabase is excluded from client selection (never public broadcast).
`supabase/chatmesh-private-rls.sql` enforces read only on channels in the signed
`chatmesh_channels` JWT claim; knowing a channel name is not authorization.

### Cloudflare (3 control-plane accounts + domain token)

| Credential                   | Account                            | Subdomain              | Observed state                                                 |
| ---------------------------- | ---------------------------------- | ---------------------- | -------------------------------------------------------------- |
| legacy global key 1          | `1a2030ca...`                      | `jc-bose`              | Workers exist                                                  |
| legacy global key 2          | `e21b0193...`                      | `renu8059r`            | Worker exists                                                  |
| legacy global key 3          | `ef220f36...`                      | `coresync-hub`         | Worker exists                                                  |
| domain token (saved, scoped) | `787bf77aa0aaae0fca9f1372684da166` | zone `clgwalamatch.in` | 12 DNS records; tunnels `nova-os` healthy, `pocketpg` degraded |

R2 is on the domain-token account (one bucket/prefix used by backups).
**Not done:** Worker/Durable Object control plane was not deployed to the three
accounts in this pass. Durable Object limits per account (requests, duration,
storage, storage ops, WebSockets, hibernation, CPU, reset) were not re-verified
via the API after the audit; this remains a Phase 4 gap. Cloudflare A/B/C are
therefore _verified candidates_, not active control-plane nodes.

### Existing infrastructure

- Vercel: existing deployment, no plan change.
- LiveKit: existing calling infrastructure, `publishUserHint` now session-aware.
- NOVA OS laptop: AMD Athlon 300U, 4 threads, 4 GB RAM (~3.36 GiB usable),
  ~858 GiB free HDD, ZRAM + HDD swap (~46 GiB). Independent inspection
  2026-12-21: available 2,437 MiB, used 926 MiB, load 0.08, HDD 25 °C, SMART
  passed, swap 0, ZRAM ~676 KiB, all 5 services active (0 restarts). Local DB
  ~15.9 MB, 900 outbox rows, 22 checkpoints, 2 daily backups, 1 restore test.

## 2. Quota profile dimensions (tracked per node)

Every sample stores: node, provider kind, exact metric, usage (nullable),
limit, reserved, metric kind (current/peak/cumulative), source
(dashboard/meter/estimate/unknown), confidence, measured_at, resets_at.
Unknown usage is stored as NULL (`unknown = true`), never as zero. The quota
engine treats unknown as stop for allocation, and computes forecast exhaustion
from the previous sample when two recent samples exist.

Configured proactive thresholds (configurable per quota type):

| Usage  | State                  | Action                                                    |
| ------ | ---------------------- | --------------------------------------------------------- |
| <60%   | allow                  | Normal allocation                                         |
| 60–69% | warn                   | Warning + forecast                                        |
| 70–74% | decline (prefer other) | Prefer less-utilized eligible provider                    |
| 75–79% | stop (nonessential)    | Stop new nonessential allocations                         |
| 80–89% | drain                  | Drain eligible sessions gradually                         |
| ≥90%   | stop (emergency)       | Emergency protection; no synthetic/new discretionary work |

Reserve: 20–30% (default 20%, configurable 20–30) excluded from usable capacity.

## 3. Zero-additional-cost capacity scenarios

Model assumptions (explicit planning estimates; replace with measured values):

- Light / Moderate / Heavy messages per user per day: 5 / 20 / 60.
- Concurrent share of DAU: 10% / 20% / 35% (stress scenario D uses 500
  simultaneous connections regardless of DAU).
- Hints per message with session-aware routing: 1.2 (vs up to 4+ before:
  providers × {conversation, user}), receipts batched, typing ≤1 per 3 s.
- DB storage ≈ 1 KiB/message; Neon compute ≈ 0.25 CU when awake, 4 h (light),
  10 h (moderate), 16 h (heavy) awake per day per active project.

| Scenario          | Msgs/day (L/M/H)         | Hints/day (L/M/H)       | Peak conn (L/M/H) | 3-Neon compute exhaustion (L/M/H, with 20% reserve)                                 |
| ----------------- | ------------------------ | ----------------------- | ----------------- | ----------------------------------------------------------------------------------- |
| A: 100 DAU        | 500 / 2,000 / 6,000      | 600 / 2,400 / 7,200     | 10 / 20 / 35      | never (4 h/d), ~32 days (10 h/d), ~20 days (16 h/d)                                 |
| B: 250 DAU        | 1,250 / 5,000 / 15,000   | 1,500 / 6,000 / 18,000  | 25 / 50 / 88      | ~80 days, ~32 days, ~20 days                                                        |
| C: 500 DAU        | 2,500 / 10,000 / 30,000  | 3,000 / 12,000 / 36,000 | 50 / 100 / 175    | ~80 days, ~32 days, ~20 days                                                        |
| D: 500 concurrent | stress ~30k/day moderate | ~36k/day                | 500 simultaneous  | Gateway local capacity verified at 500; DB write path tested under concurrent tests |

Provider ceilings:

- Ably messages: 2 apps × 6M = 12M hints/month. Scenario C heavy = 36k/day × 30
  = 1.08M/month → ~11% of Ably capacity; no exhaustion in the modeled month.
- Concurrent connections: Ably 2×500 + Supabase 200 + laptop 750 = 2,150
  theoretical, but Ably channels are the tighter limit (500/app): session-aware
  routing keeps channel count proportional to active conversations, not to
  registered accounts.
- Database: 1 KiB/message → 500 DAU heavy = 30 MB/day ≈ 0.9 GB/month; three
  Neon projects (1 GB each) provide ~2–3 months at heavy load before archiving
  or a new free account is needed. This is **not** unlimited capacity.
- R2: backups of <1 GB database with weekly/daily retention stay well under the
  free 10 GB bucket target at projected growth.

## 4. Reduction vs previous phases (model vs measured)

| Metric                                | Original / Phase 3 behavior                                      | Phase 4                                               | Basis                                |
| ------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------ |
| Realtime connections per browser user | one per feature (thread, ringer) and per tab                     | 1 per tab, 1 per browser via leader election          | connection-manager unit tests        |
| Provider publications per hint        | eligible providers × 2 channels (fan-out; incident 878 channels) | serving providers only, per-destination idempotency   | dispatch code + partial-success test |
| Poll frequency while connected        | 4 s ringer / 15 s thread                                         | 30 s ringer / 60 s thread (only when truly connected) | thread.tsx, call-ringer.tsx          |
| Outbox idle polls per day             | 43,200 fixed 2 s                                                 | exponential idle backoff to 30 s (~2,880/day max)     | outbox-worker.ts                     |
| Rate-limit DB failure                 | silent in-memory fallback everywhere                             | fail-closed in production                             | ratelimit.ts                         |
| Quota unknown                         | treated as 0 (manufactured)                                      | NULL/unknown → stop allocation                        | engine tests                         |
| Backup restore check                  | row counts only                                                  | counts + critical-table checksums + schema version    | restore-test.ts                      |

Actual production savings are **not measured** because no production traffic
was changed.

## 5. Dashboard questions

The admin infrastructure snapshot (`lib/chatmesh/infra/snapshot.ts`) exposes
nodes, admission, quota per dimension, capacity plan, outbox depth, backup and
restore-test ages, and NOVA telemetry. It does not yet include a database
partition placement view (DatabaseMesh placement records exist in schema but no
migration/placement runner was completed) nor a live Cloudflare DO control-plane
view. Those remain incomplete.

## Phase 4B capacity correction (2026-12-21)

Full inventory/permissions: `provider-operational-matrix.md`.

### Five distinct capacity categories

| Category                          | Neon staging (A2/A3B)                                                              | Ably (2 apps)                                                     | Supabase                                                               | CF control plane                                        | NOVA gateway                                                             |
| --------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------ |
| 1. Theoretical                    | 100 CU-h/project/month at 0.25 CU = 400 active h; 1 GB storage, 5 GB egress        | 500 connections, 500 channels, 500 MAU, 6M msgs/mo per account    | 500 MB DB, 5 GB egress, 200 realtime users/project                     | Worker/DO free-tier limits                              | Laptop resources; not pooled                                             |
| 2. Provisioned                    | 0.25 CU fixed min=max; A2 + A3B staging + dev project                              | 2 independent apps/accounts, nodes healthy                        | `supabase-chatmesh-3` healthy; SIH untouched/excluded                  | 3 independent Workers/DOs A/B/C                         | 1 gateway node + aux controller + local PostgreSQL                       |
| 3. Operational                    | A2/A3B healthy, 18 migrations, 54 tables, idle/suspend verified, live drill passed | low-volume token 201 both; no high-volume tests                   | existing projects ACTIVE_HEALTHY; third node verified                  | live consistency epoch 4/version 34 converged           | healthy; prior 500-conn benchmark 1000/1000 frames, RSS ~70 MiB, 0 leaks |
| 4. Safe allocatable after reserve | 75 CU-h/project = 300 active h/month = 10 h/day per project                        | free per account; 24 h usage unknown, not zero                    | quota/JWT secret not exposed → unknown, not zero                       | no load reserve measured                                | keep host headroom; separate from Neon billing                           |
| 5. Failover-verified              | A2↔A3B logical failover: 53-table snapshot, fences, recovery epoch 4 (live)        | replacement prepared via registry/secretRef, not live failed over | replacement prepared; RLS/private token retained; not live failed over | stale/conflict/lease-isolation/race tests passed (live) | non-canonical; reconnect/replay path covered by benchmark/unit tests     |

### Neon compute model (measured/estimated/unknown)

- **Measured:** A2 active 1.427 h (0.357 CU-h), A3B active 1.209 h (0.302 CU-h)
  today from provider operations; both idle/suspended after ~315 s autosuspend;
  passive readyz = 0 DB queries.
- **Estimated:** light 100 DAU 60.6 CU-h/month (within 75 safe reserve); moderate
  250 DAU 75.9 CU-h/month (0.9 over 25% reserve, within 100 free); heavy 500 DAU
  106.1 CU-h/month (exceeds 100 free and 75 safe — needs second project or smaller
  active window). 500 concurrent stress adds ~0.0625 CU-h/run compute-hours;
  latency/throughput measured in soak report.
- **Unknown:** Neon `consumption_history` API 404; storage/billing line items
  unavailable; Supabase usage/JWT secret; Ably 24 h quota not polled.
- **Replication/standby:** one `read_write` endpoint per Neon project; no native
  read replica/standby compute; each A↔B logical drill adds ~0.0094 CU-h per
  project (~135 s active) — does not defeat autosuspend savings. If native
  replicas are enabled, remeasure because they add compute consumption.
