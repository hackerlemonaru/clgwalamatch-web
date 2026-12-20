# ChatMesh Phase 3 engineering report

Branch `feat/chatmesh` (based on Phase 2 commit `b65ef63`). Production `main`, the
production database and production traffic were not touched. No secret value
appears in this report or in the repository. Raw measurements are in
`docs/chatmesh/phase-3-results/`.

## 1. Summary of what shipped

- **NOVA laptop server integrated as a replaceable infrastructure node** with
  systemd units, a loopback staging PostgreSQL 17 cluster, a native WebSocket
  gateway, a prebuilt Next.js standalone API, a telemetry agent, a persistent
  outbox worker, and backup/quota/hardware timers.
- **Public gateway route** `https://chatmesh.clgwalamatch.in` and
  `wss://chatmesh.clgwalamatch.in/ws` added through the existing Cloudflare
  tunnel, with the existing `clgwalamatch.in` and `ssh.clgwalamatch.in` routes
  preserved. The staging API and PostgreSQL are loopback-only.
- **Phase 3 control-plane code**: additive migration
  `drizzle/0015_chatmesh_phase3.sql` (`node_telemetry`, `database_placements`),
  NOVA health/capacity/snapshot modules, telemetry ingest and admin snapshot
  APIs, the `/admin/infrastructure` dashboard, multi-account provider
  registration/quota/placement scripts, telemetry- and quota-aware realtime
  selection and outbox publishing.
- **Validation**: 50/100/250/500 synthetic user tests passed for the public
  gateway, loopback HTTP API and core chat database benchmark; telemetry
  hysteresis, encrypted backup, restore drill, backup deferral, gateway outage,
  database outage, quota collection and public WebSocket publish/reconnect were
  exercised live on the staging setup.
- **Two real bugs were found and fixed during validation**: an outbox worker
  that processed rows sequentially and never reclaimed expired leases, and a
  telemetry agent whose memory limits caused it to stall in uninterruptible
  sleep and report false gateway failures.

## 2. Constraints preserved

| Constraint                                                              | State                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production `main`, production database and production traffic untouched | Yes. No production deployment or Neon migration was performed.                                                                                                                                          |
| Recurring cloud spend at ₹0                                             | Yes. Existing Cloudflare R2 bucket, existing tunnel/DNS, existing free provider accounts; no paid service added.                                                                                        |
| PostgreSQL durability                                                   | `fsync=on`, `synchronous_commit=on`, `full_page_writes=on`; WAL and fsync were not disabled.                                                                                                            |
| PostgreSQL not public                                                   | Yes. `listen_addresses = '127.0.0.1'`, port `55432`; pg_hba allows loopback only (staging trust auth, local only).                                                                                      |
| NOVA memory controller and slices preserved                             | Controller, writeback tier, config and existing units were not modified. Only whitelisted `chatmesh-*.service`/`.timer` units were installed.                                                           |
| SSH/tunnel not changed unnecessarily                                    | No SSH authentication/password/authorized-key change; no tunnel disconnect test. Only the additive `chatmesh` ingress rule and DNS CNAME were added.                                                    |
| Secrets                                                                 | No private key or secret value copied into the repo or logs. Staging environment is root-only `/etc/chatmesh/chatmesh.env` (`0600 root:root`); the temporary upload copy under `/home/aru` was removed. |

## 3. NOVA deployment topology

NOVA resources: 4 vCPU threads, 3363 MiB RAM, 931.5 GiB HDD (`/dev/sda`,
916 GiB root filesystem, 49 GiB used, 858 GiB free), Node.js `v20.19.2`,
PostgreSQL `17.12`.

| Unit / artifact                                 | Path / endpoint                                                                                                 | Slice                           | Key limits / notes                                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `chatmesh-pg.service`                           | `/usr/lib/postgresql/17/bin/postgres -D /var/lib/chatmesh/pgdata`; `127.0.0.1:55432`; socket `/run/chatmesh-pg` | `novachatmesh-critical.slice`   | `shared_buffers=96MB`, `max_connections=40`, WAL/fsync on; `MemoryHigh=288M`, `MemoryMax=384M`; enabled, active |
| `chatmesh-gateway.service`                      | `/opt/chatmesh/bin/laptop-gateway.mjs`; `ws://127.0.0.1:8787/ws`, `/healthz`, `/publish`                        | `novachatmesh-critical.slice`   | max connections `750`; `MemoryHigh=64M`, `MemoryMax=128M`; enabled, active                                      |
| `chatmesh-api.service`                          | `/opt/chatmesh/api/server.js` (Next 15.5.29 standalone); `127.0.0.1:3101`                                       | `novachatmesh-critical.slice`   | `NODE_OPTIONS=--max-old-space-size=256`; `MemoryHigh=320M`, `MemoryMax=448M`; enabled, active                   |
| `chatmesh-agent.service`                        | `/opt/chatmesh/bin/nova-node-agent.mjs`; posts to `http://127.0.0.1:3101/api/chatmesh/node/telemetry`           | `novachatmesh-critical.slice`   | 30 s interval; `MemoryHigh=64M`, `MemoryMax=128M` (raised from 24M/48M); active                                 |
| `chatmesh-outbox-worker.service`                | `/opt/chatmesh/bin/chatmesh-outbox-worker.mjs`; poll `2000 ms`                                                  | `novachatmesh-background.slice` | `MemoryHigh=96M`, `MemoryMax=160M`; row concurrency default 8; active                                           |
| `chatmesh-backup-checkpoint.timer` / `.service` | `/opt/chatmesh/bin/chatmesh-backup.mjs --kind=checkpoint`                                                       | background                      | 15-minute encrypted checkpoint manifest; deferred under NOVA defer flag; active                                 |
| `chatmesh-backup-daily.timer` / `.service`      | `/opt/chatmesh/bin/chatmesh-backup.mjs --kind=daily`                                                            | background                      | daily encrypted logical dump to R2; always runs; active                                                         |
| `chatmesh-quota.timer` / `.service`             | `/opt/chatmesh/bin/chatmesh-quota.mjs`                                                                          | background                      | provider quota collector; active                                                                                |
| `chatmesh-hardware-probe.timer` / `.service`    | `/opt/chatmesh/bin/hardware-probe.sh` -> `/run/chatmesh/hardware.json`                                          | critical                        | root probe for SMART/temperature, sanitized JSON; active                                                        |

Ownership: `/opt/chatmesh/**` root-owned (`0755` dirs, `0644` files; `.next/cache`
is `chatmesh:chatmesh 0750`); `/etc/chatmesh` `0700 root:root`; env
`/etc/chatmesh/chatmesh.env` `0600 root:root`; data
`/var/lib/chatmesh` `0750 chatmesh:chatmesh`. The installer did not modify SSH,
the existing tunnel unit, or NOVA slices.

PostgreSQL staging config keeps durability on (`fsync = on`,
`synchronous_commit = on`, `full_page_writes = on`, `wal_compression = on`),
with a 96 MiB shared buffer, 32 MiB maintenance work memory, 15-minute
checkpoint timeout and 512 MiB max WAL.

## 4. Public gateway and DNS

- Active tunnel: `nova-os` (`38004a61-7595-4b10-82dd-0037a6dc4a33`) in the
  `clgwalamatch.in` zone account.
- Tunnel ingress after the additive change:
  1. `clgwalamatch.in -> http://localhost:80` (unchanged)
  2. `ssh.clgwalamatch.in -> ssh://localhost:22` (unchanged)
  3. `chatmesh.clgwalamatch.in -> http://localhost:8787` (added)
  4. catch-all `http_status:404` (unchanged)
- DNS: proxied CNAME `chatmesh.clgwalamatch.in -> 38004a61-7595-4b10-82dd-0037a6dc4a33.cfargotunnel.com`
  created in zone `clgwalamatch.in` (`dc473e104be1ec7d406cd34f07fbc597`), record id
  `59f8be9a4cea01d8c602fe0ea1020a67`.
- The scoped `CLOUDFLARE_API_TOKEN` has zone DNS and tunnel-configuration access;
  the legacy global API keys do not have access to this zone and should be
  rotated before production use.
- Verified: public HTTPS `GET /healthz` returns 200; unauthenticated `POST /publish`
  returns 401; a 2-user WSS session authenticated, received published hints and
  reconnected. The gateway exposes only `/ws`, `/publish` and `/healthz`; the
  staging API and PostgreSQL are not publicly routed.

## 5. Multi-account registry, quota and database placement

`register-providers` recorded 13 nodes in staging:

- **Owner-approved, healthy (6)**: `ably-clgwalamatch-1` (p110),
  `ably-clgwalamatch-2` (p105), `supabase-clgwalamatch-realtime` (p100),
  `laptop-ws-gateway` (p120, registered after staging install),
  `neon-clgwalamatch-dev` (p90, core/chat-store), `r2-cwm-profile-media` (p80).
- **Not approved (`new`, 7)**: `neon-renu-dalal-account` (valid account, no
  project yet), `neon-ymca` (existing project, candidate only),
  `supabase-sih-inactive`, `supabase-tracker-inactive`, and
  `cloudflare-controller-a/b/c` (no Worker/Durable Object deployed).

Quota collector recorded 18 samples. Ably usage was sampled from the provider
API (`source=measured`); Neon and Supabase dimensions remain pessimistic
`estimate` values because Neon's free plan has no `consumption_history` access
(404 even with `org_id`) and Supabase has no usable usage endpoint on the
current plan. All nodes currently show `allow` admission at their sampled usage.

`db-placement.ts --upsert` recorded placement `partition=default` with plan
`action: none`, reason `source_has_runway`; it does not move data or change
`DATABASE_URL`.

## 6. Telemetry and adaptive placement

The NOVA agent sends only the bounded, sanitized schema (memory/PSI, load, disk,
temperature/SMART, network latency, gateway counts, workload statuses) to the
node's telemetry endpoint, authenticated with the node shared secret. Server
validation rejects unknown fields and state changes use hysteresis:

- Non-draining to `warning`/`draining`: 2 consecutive agreeing samples spanning
  at least 20 s.
- Recovery from `draining` to `healthy`: 3 consecutive healthy samples spanning
  at least 20 s; `draining -> warning` is never applied directly.
- Operator-owned states (`new`, `verifying`, `read_only`, `quarantined`,
  `retired`) are never changed by telemetry.
- Realtime selection ranks healthy before warning/telemetry-deferred nodes and
  excludes fresh `reduceNewWorkloads`/unreachable-gateway nodes. Outbox
  publishers also skip quota-drained or NOVA-deferred nodes.

Live telemetry run:

- After the first install the agent ran at `MemoryHigh=24M`/`MemoryMax=48M`,
  grew to ~81 MiB RSS, entered `D` state and stalled collection; its samples
  reported gateway unreachable and host memory PSI ~95%, which correctly
  drained the laptop node.
- Raising the limits to `MemoryHigh=64M`/`MemoryMax=128M` and restarting fixed
  the stall. Subsequent samples reported `mode=normal`, `availableMiB≈2485–2545`,
  `memoryPsi≈0.00–0.02`, gateway reachable, latency `190–240 ms`.
- The node transitioned from `draining` back to `healthy` at
  `2026-12-20T19:48:31Z` after 3 stable healthy samples. Live telemetry,
  hysteresis and the dashboard snapshot were verified; the admin HTML page was
  not opened in a browser (unauthenticated requests correctly return 404).

## 7. Measurements

### 7.1 Host and storage

- Memory after tests: 3363 MiB total, ~2440 MiB available, 923 MiB used.
- Swap: `/dev/zram0` 2 GiB, `/dev/zram1` 2 GiB, `/swapfile` 2 GiB,
  `/swapfile-chatmesh-emergency` 40 GiB. After the agent fix, active swap use
  was near zero (676 KiB on zram0 observed).
- SMART: `PASSED`, temperature 26 °C, reallocated sectors 0, pending sectors 0,
  **CRC errors 32** (see flaws).
- Direct sequential I/O (64 MiB): 161 MB/s write, 177 MB/s read.
- `pg_test_fsync -s 2` (O_DIRECT):
  - `fdatasync`, one 8 kB write: **25.9 ops/s, 38.6 ms/op**
  - `fdatasync`, two 8 kB writes: **40.6 ops/s, 24.6 ms/op**
  - `fsync`: **7.6 ops/s, 131.5 ms/op**
- Warm API DB probe: 4–35 ms; after a database restart: 11 ms.

HDD fsync latency of ~25–39 ms per commit is the main storage constraint for
staging writes and outbox updates. It is visible in the core benchmark below.

### 7.2 Service memory and CPU after tests

| Unit                            | Current memory | Peak memory | Restarts |
| ------------------------------- | -------------: | ----------: | -------: |
| `chatmesh-gateway`              |        30.9 MB |     34.9 MB |        0 |
| `chatmesh-api`                  |       115.1 MB |    182.5 MB |        0 |
| `chatmesh-pg`                   |        71.5 MB |     84.0 MB |        0 |
| `chatmesh-agent`                |        23.3 MB |     54.5 MB |        0 |
| `chatmesh-outbox-worker`        |        38.1 MB |     67.3 MB |        0 |
| `novachatmesh-critical.slice`   |       241.7 MB |    287.3 MB |        — |
| `novachatmesh-background.slice` |        42.8 MB |    201.3 MB |        — |

`novachatmesh-background.slice` peak includes the daily backup run; normal
steady usage is much lower.

### 7.3 Public WebSocket gateway load (Cloudflare path)

Synthetic clients connected over `wss://chatmesh.clgwalamatch.in/ws`, received
3 published hints per level, then all reconnected in a storm. Results in
`docs/chatmesh/phase-3-results/gateway-load.json`.

| Users | Connected | Failed connects | Connect p95 | Delivery p95 | Deliveries | Frames received | Publish failures | Reconnect | Gateway RSS |
| ----: | --------: | --------------: | ----------: | -----------: | ---------: | --------------: | ---------------: | --------: | ----------: |
|    50 |        50 |               0 |      906 ms |       193 ms |        3/3 |         150/150 |                0 |     50/50 |      58 MiB |
|   100 |       100 |               0 |      751 ms |       250 ms |        3/3 |         300/300 |                0 |   100/100 |      61 MiB |
|   250 |       250 |               0 |      488 ms |       643 ms |        3/3 |         750/750 |                0 |   250/250 |      67 MiB |
|   500 |       500 |               0 |      578 ms |       529 ms |        3/3 |       1500/1500 |                0 |   500/500 |      72 MiB |

Gateway counters showed `rejected=0`, `authFailures=0`; unauthenticated publish
returned 401. The 750-connection cap and 128 MiB cgroup limit were not hit.

### 7.4 Loopback Next.js HTTP load

500 requests were measured against `/api/healthz` and
`/api/readyz?probe=1` on `127.0.0.1:3101` (4 requests per synthetic user).
Results in `docs/chatmesh/phase-3-results/http-load.json`.

| Concurrent users | Requests | Failed | `/api/healthz` p95 | `/api/readyz` p95 | Throughput |
| ---------------: | -------: | -----: | -----------------: | ----------------: | ---------: |
|               50 |      200 |      0 |             303 ms |            807 ms |  135 req/s |
|              100 |      400 |      0 |            1250 ms |           1961 ms |  187 req/s |
|              250 |     1000 |      0 |            3209 ms |           4375 ms |  216 req/s |
|              500 |     2000 |      0 |            4590 ms |           7238 ms |  254 req/s |

This is a saturation probe, not production sizing: every request hit the
loopback API at once, and the default DB pool is 5 connections with
`max_connections=40`. Errors were zero, but p95 latency at 250–500 concurrent
API requests is too high for interactive traffic on this 4-thread laptop.

### 7.5 Core durable-chat benchmark (staging PostgreSQL)

Each synthetic user performed a transactional message append and a sync page
read against loopback PostgreSQL, with up to 50 concurrent workers per level.
Results in `docs/chatmesh/phase-3-results/core-bench.json`.

| Users |      OK | Send p95 | Sync p95 | Throughput |
| ----: | ------: | -------: | -------: | ---------: |
|    50 |   50/50 |   799 ms |   715 ms | 56.3 ops/s |
|   100 | 100/100 |   665 ms |   650 ms | 67.8 ops/s |
|   250 | 250/250 |   586 ms |   630 ms | 71.0 ops/s |
|   500 | 500/500 |   515 ms |   561 ms | 80.4 ops/s |

Each op includes an fsynced write path on the HDD, so throughput stays in the
tens of ops/s per worker pool; this is consistent with the measured 25–39 ms
fdatasync latency. `node_telemetry` and synthetic bench rows in staging are
synthetic-only.

### 7.6 Backups, restore and outage tests

- **Checkpoint** (staging R2 `backups/chatmesh/laptop-staging/checkpoints/...`):
  64–72 table rows, 14 critical checksums, ~2.57 KiB encrypted; retention kept
  2 checkpoints (within 48 h).
- **Daily encrypted dump** (`.../daily/2026-12-20/cwm-daily-20261220T194759Z.cwm.enc`):
  71 rows across 45 tables, 8065 bytes encrypted; daily retention kept 1.
- **Restore drill** (`restore-test.ts --from-r2` against staging database, into
  fresh `chatmesh_restore_test`): **71 rows across 45 tables, count mismatches
  0**, preserved `admin_audit_log=26`; recorded `restore_test` row in
  `backup_runs`.
- **Deferral test**: with a synthetic NOVA status file containing
  `defer_optional_jobs: true`, checkpoint exited with
  `checkpoint deferred: NOVA memory controller requested defer_optional_jobs/reduce_new_workloads`.
  The daily dump path is intentionally not deferred.
- **Gateway outage**: stopping `chatmesh-gateway` made local
  `127.0.0.1:8787/healthz` unreachable; starting it restored HTTP 200. Public
  `/healthz` returned 200 afterward.
- **Database outage**: stopping `chatmesh-pg` made
  `/api/readyz?probe=1` return HTTP 503 `{"ok":false,"db":"down","mode":"probe"}`;
  restarting PostgreSQL returned HTTP 200 with 11 ms DB latency. All five main
  units ended active.

### 7.7 Outbox throughput bug found and fixed

After the 500-user benchmark, 900 synthetic outbox rows existed. The original
worker published each row sequentially across providers and channels (~8 s per
row, ~0.12 rows/s), so the 60 s lease expired before a batch finished and
`claimOutboxBatch` never selected expired `leased` rows. Only 59 rows had been
published after several minutes.

Fix (in source and redeployed worker/API):

- Publish all provider/channel targets for a row concurrently and process rows
  with bounded concurrency (`OUTBOX_CONCURRENCY`, default 8).
- Include expired `leased` rows in `claimOutboxBatch` so a dead/stalled worker
  cannot strand a batch forever.
- Result: all **900/900** synthetic rows reached `published` (first created
  `19:50:13Z`, last published `20:02:48Z`; the remaining backlog drained within
  about 5 minutes after the worker restart). Hints are content-free and
  at-least-once safe, so a duplicate on lease expiry is harmless.

## 8. Capacity estimates (model, not a guarantee)

The dashboard model assumes 20 messages/DAU/day, 3 realtime events per message,
20% peak concurrency, 1 KiB DB per message, 2 Neon projects (200 CU-h/month and
0.5 GB each), two Ably apps plus one Supabase Realtime project (1,350 total
realtime connection capacity with the 750-connection laptop gateway), and 10 GB
R2. Values are stored in `phase-3-results/infrastructure-snapshot.json`.

|  DAU | Messages/month | Realtime msgs/month | Peak concurrent / capacity | DB storage/month | Months until DB full | Neon CU-h/month | Backups GB | Laptop RAM | Bottlenecks                                 |
| ---: | -------------: | ------------------: | -------------------------: | ---------------: | -------------------: | --------------: | ---------: | ---------: | ------------------------------------------- |
|  100 |         60,000 |             180,000 |                  20 / 1350 |        0.0572 GB |                 17.5 |             200 |       0.18 |    181 MiB | `neon_compute_hours`                        |
|  250 |        150,000 |             450,000 |                  50 / 1350 |        0.1431 GB |                  7.0 |             200 |       0.45 |    183 MiB | `neon_storage_growth`, `neon_compute_hours` |
|  500 |        300,000 |             900,000 |                 100 / 1350 |        0.2861 GB |                  3.5 |             200 |       0.90 |    186 MiB | `neon_storage_growth`, `neon_compute_hours` |
| 1000 |        600,000 |           1,800,000 |                 200 / 1350 |        0.5722 GB |                  1.7 |             200 |       1.80 |    191 MiB | `neon_storage_growth`, `neon_compute_hours` |

The model says the free Neon compute allowance (200 CU-h across two accounts)
is exhausted by day 28 at any non-zero DAU under its always-on assumption, and
storage growth becomes binding above ~100 DAU. These are planning estimates:
Neon autosuspend, actual message size and real event fan-out change the result.
The measured laptop limits (gateway 500 connections at 72 MiB, 750 cap; HDD
fsync 25–39 ms; API health saturation at 250–500 concurrent probes) should be
used alongside the model before expecting production traffic at these levels.

## 9. Failure modes, failover and recovery

- **Node health**: telemetry drives `healthy -> warning -> draining` with
  hysteresis; recovery from draining requires 3 healthy samples over 20 s.
  Operator-owned states are protected. When the laptop is draining/deferred,
  realtime selection excludes it and orders remaining healthy paid/free
  providers first; outbox publishers also skip it.
- **Gateway failure**: health checks fail, agent recommends draining, public
  `/healthz` and `/publish` fail while the API and database remain
  independently reachable on loopback. Restarting the unit restores service;
  the failed-outage test passed.
- **Database failure**: `/api/readyz` returns 503 while the API process stays
  up; PostgreSQL restarts cleanly and reconnects (200 in 11 ms); outbox worker
  retries pending rows with backoff.
- **Outbox**: transactional rows are leased for 60 s and now reclaim expired
  leases; publishing is at-least-once and content-free, clients resync
  canonical history via `/api/chatmesh/sync`.
- **Backups**: checkpoints can be deferred under NOVA memory pressure; daily
  encrypted dumps always run. Restore was verified end-to-end from R2 into a
  fresh loopback database with row-count and retention-record checks.
- **Provider replacement**: registry states (`draining`, `quarantined`,
  `retired`, `new`, `verifying`) and quota admission decide eligibility;
  `db-placement.ts` only plans/records migration targets, never migrates data or
  changes the production database.
- **Single-laptop failure**: production app and production Neon are untouched.
  On this staging deployment, the laptop hosts the staging API and database, so
  losing the laptop removes staging control-plane service; the public gateway
  stops and clients fall back to polling if configured, while production is not
  affected.

## 10. Rollback

1. **Production**: no production change was made; keep `main` and production
   Vercel/Neon on their current deployment. If the Phase 3 branch is not rolled
   out, no production rollback is needed.
2. **NOVA staging**: stop and disable the `chatmesh-*.service` and `.timer`
   units; optionally remove `/etc/systemd/system/chatmesh-*`, reload systemd,
   and remove `/opt/chatmesh`, `/etc/chatmesh`, `/var/lib/chatmesh` after taking
   any staging data needed. Do not touch NOVA controller, SSH, or
   `nova-cloudflared` units.
3. **Cloudflare**: delete the `chatmesh` CNAME record (id
   `59f8be9a4cea01d8c602fe0ea1020a67` in zone
   `dc473e104be1ec7d406cd34f07fbc597`) and remove the
   `chatmesh.clgwalamatch.in -> http://localhost:8787` rule from the `nova-os`
   tunnel configuration, restoring the previous two ingress rules plus
   `http_status:404`. The existing `clgwalamatch.in` and `ssh.clgwalamatch.in`
   routes remain unchanged.
4. **Code**: revert the Phase 3 commit on `feat/chatmesh` (or redeploy commit
   `b65ef63`); migration 0015 is additive and was applied only to local/staging
   databases, not production.

## 11. Flaws, risks and things not verified

- **HDD health**: CRC errors count 32 and fsync ~25–39 ms/op. SMART overall is
  `PASSED` with zero reallocated/pending sectors, but the SATA cable/disk
  should be inspected/replaced before trusting the laptop for heavier write
  load. The 40 GiB emergency swapfile is on the same HDD.
- **Laptop stamina**: memory limits were tuned once after real starvation. The
  agent is sensitive to Node/fetch memory usage; monitor `MemoryHigh` events and
  keep it outside the background reclaim slice.
- **Staging DB auth**: `pg_hba.conf` uses trust for loopback staging access.
  This is not public, but any local account can connect; production must use
  credentials/TLS and a separate role.
- **Outbox lease**: the default 60 s lease can still allow duplicate publishes
  if a provider stalls longer than the lease and another worker claims the row.
  Hints are content-free/idempotent; if stricter exactly-once is required,
  increase the lease or add per-row lease renewal.
- **Provider APIs**: Neon/Supabase quota values are estimates; Ably usage is
  measured. No live quota-exhaustion failover was performed on NOVA (covered by
  local registry/quota tests and selection filtering).
- **Admin UI**: snapshot generation and 404 auth gating were verified
  server-side; the dashboard page was not visually inspected in a browser.
- **Windows standalone packaging**: Next's Windows standalone build requires
  elevation for symlinks; copying pnpm standalone trees dereferences links and
  drops sibling packages, so Linux sharp and top-level pnpm packages were
  explicitly added to the staging artifact. The manual deployment helpers live
  in the git-ignored `.secrets` directory and are not committed; a reproducible
  CI/Linux build step is still needed before production rollout.
- **Cloudflare**: legacy global API keys should be rotated/replaced by scoped
  tokens; Durable Object controllers remain registry candidates only.
- **Mobile**: no physical Android device test was performed; browser/UA
  compatibility work from Phase 2 was not repeated here.
- **Production data**: benchmark users/matches/messages/outbox rows exist only
  in the staging database; they are synthetic and do not touch production.

## 12. Production rollout blockers and next steps

1. Obtain production rollout approval (Vercel/deployment token or authorized
   deployment path) before touching production; keep production `main` frozen
   until then.
2. Back up production Neon, apply additive migration `0015` and verify the
   production rollout in a controlled window; set production env names (no
   secrets in repo).
3. Decide the production gateway topology: public `chatmesh` route currently
   reaches staging only; production API/PG must remain private unless explicitly
   routed and authenticated.
4. Fix/observe laptop hardware (CRC errors, HDD latency), rotate legacy
   Cloudflare keys, and add CI automated Linux standalone packaging.
5. Plan provider capacity for >100 DAU (Neon compute/storage replacement) and
   re-run load tests with production-like DB pool/API sizing.
6. Run physical Android/browser checks for the admin dashboard and realtime
   failover path.

## 13. Evidence

- `docs/chatmesh/phase-3-results/gateway-load.json` — public WebSocket load,
  delivery and reconnect measurements.
- `docs/chatmesh/phase-3-results/http-load.json` — loopback Next.js API load
  probe measurements.
- `docs/chatmesh/phase-3-results/core-bench.json` — staging PostgreSQL durable
  chat benchmark.
- `docs/chatmesh/phase-3-results/infrastructure-snapshot.json` — sanitized
  infrastructure snapshot generated against staging (nodes, quota, telemetry,
  backups, outbox, capacity model).
- Local verification: `pnpm lint` passed, `pnpm typecheck` passed, full
  `TEST_DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm_test pnpm test` passed
  **22 files / 126 tests**, and the standalone Next build passed.

## 14. Complete work log

1. **NOVA inspection.** Connected over SSH through the existing Cloudflare
   Access path and recorded host, OS, kernel, CPU, memory, HDD/SMART, mounts,
   Node.js, PostgreSQL, swap, ZRAM, cgroup slices, memory-controller files and
   `/run/nova-memory/status.json`. Read the existing tunnel and DNS routing
   without changing SSH authentication, passwords, authorized keys or tunnel
   settings beyond the additive ChatMesh route.
2. **Memory-controller review and host measurements.** Reviewed the installed
   controller, writeback tier and slice policy. Confirmed Cloudflared and SSH
   were excluded from targeted reclamation and that the existing controller was
   preserved. Measured sequential disk I/O, `pg_test_fsync` durability latency,
   SMART state, CPU temperature, swap devices and filesystem free space.
3. **Staging artifact build.** Built the Next.js standalone API on Windows.
   Used an elevated build for symlinks, restored top-level pnpm packages and
   Linux sharp/libvips packages dropped when copying the dereferenced tree, and
   added a `createRequire` banner for esbuild ESM bundles.
4. **Service installation.** Created service user `chatmesh`; installed
   root-owned files under `/opt/chatmesh/{bin,api}`, root-only environment at
   `/etc/chatmesh/chatmesh.env` (`0600`) and data at `/var/lib/chatmesh`. Placed
   API, gateway, PostgreSQL, agent and hardware probe in
   `novachatmesh-critical.slice`, and outbox/backup/quota workers in
   `novachatmesh-background.slice` with cgroup memory limits. Enabled all
   services and timers.
5. **Staging database.** Initialized loopback-only PostgreSQL 17 on
   `127.0.0.1:55432` with durable WAL/fsync settings, applied migrations through
   `0015`, and seeded synthetic staging data. Verified PostgreSQL was reachable
   only on loopback and that the existing NOVA controller, SSH and tunnel units
   remained unchanged.
6. **Public route.** Added the proxied DNS CNAME
   `chatmesh.clgwalamatch.in` and the additive `nova-os` tunnel ingress rule to
   `http://localhost:8787`, while preserving `clgwalamatch.in`,
   `ssh.clgwalamatch.in` and the catch-all 404. Verified public `/healthz` 200,
   unauthenticated `/publish` 401 and a two-user authenticated WebSocket session
   with publish, delivery and reconnect.
7. **Phase 3 control-plane code.** Added migration `0015` (`node_telemetry`,
   `database_placements`), NOVA health/hysteresis, capacity model, snapshot,
   database-placement planner, telemetry ingest and admin snapshot endpoints,
   the authenticated `/admin/infrastructure` page, quota-aware provider
   registration/collection, and telemetry/quota-aware realtime selection and
   outbox publishing. Added matching tests and benchmark/load scripts.
8. **Provider registry and quota.** Registered 13 provider nodes across the
   available accounts without approving candidates automatically, collected 18
   quota samples, and recorded a non-destructive placement plan for partition
   `default` (`action: none`, `source_has_runway`). Did not change
   `DATABASE_URL` automatically or move data.
9. **Telemetry validation and fix.** Ran the NOVA node agent live. Its initial
   memory limits (`24M/48M`) caused RSS growth, `D` state and stalled probes,
   which correctly drove the node to `draining`. Raised limits to `64M/128M`,
   restarted the agent, verified normal telemetry, and confirmed recovery to
   `healthy` at `2026-12-20T19:48:31Z` after three healthy samples.
10. **Load and durability benchmarks.** Ran synthetic 50/100/250/500-user
    tests over the public WebSocket path, loopback API HTTP path and core
    PostgreSQL chat path. All requests completed without failures; measurements
    and saturation points are recorded in Section 7 and the result JSON files.
11. **Backup, restore and outage tests.** Ran encrypted checkpoint and daily
    backups to the existing staging R2 prefix, restored the daily dump into a
    fresh `chatmesh_restore_test` database with zero row-count mismatches, and
    verified checkpoint deferral under `defer_optional_jobs`. Stopped and
    restarted the gateway and PostgreSQL to verify health responses and
    recovery.
12. **Outbox bug fix.** Found sequential publishing and missing expired-lease
    reclamation. Changed publishing to parallel provider/channel fan-out with
    bounded row concurrency and made `claimOutboxBatch` reclaim expired leases.
    Rebuilt and redeployed the API and worker. All 900 synthetic outbox rows
    reached `published`.
13. **Final checks and cleanup.** Ran lint, typecheck, the full local test suite
    (22 files / 126 tests) and standalone build, wrote this report and result
    JSON files, removed temporary secret-bearing staging uploads from
    `/home/aru`, and committed and pushed `b0953fe` to `origin/feat/chatmesh`.
    A final check after the commit confirmed all 9 staging services/timers
    active, API `readyz` 200, gateway/public `/healthz` 200, and local lint,
    typecheck and 126 tests passing.

## 15. Source files changed in commit `b0953fe`

**Application and UI**

- `app/admin/admin-nav.tsx`
- `app/admin/infrastructure/page.tsx`
- `app/admin/infrastructure/auto-refresh.tsx`
- `app/api/admin/chatmesh/infrastructure/route.ts`
- `app/api/chatmesh/node/telemetry/route.ts`

**Database and library code**

- `drizzle/0015_chatmesh_phase3.sql`, `drizzle/meta/0015_snapshot.json`,
  `drizzle/meta/_journal.json`
- `lib/db/schema.ts`
- `lib/chatmesh/infra/{nova,capacity,database-placement,snapshot}.ts`
- `lib/chatmesh/infra/{infra,telemetry-selection}.test.ts`
- `lib/chatmesh/core/chat.ts`
- `lib/chatmesh/realtime/{dispatch,select}.ts`
- `lib/chatmesh/realtime/realtime.test.ts`

**Scripts and services**

- `scripts/chatmesh/{load-gateway.mjs,load-http.mjs,bench-core.ts,outbox-worker.ts,db-placement.ts}`
- `scripts/chatmesh/{backup,collect-quota,register-providers}.ts`
- `services/laptop-gateway/{server.mjs,nova-node-agent.mjs}`
- `services/nova/*` (systemd units and timers, `install-nova.sh`,
  `hardware-probe.sh`, `postgresql.conf`, `pg_hba.conf`)

**Configuration, docs and build/test setup**

- `.env.example`, `next.config.ts`, `package.json`, `eslint.config.mjs`,
  `vitest.config.ts`
- `docs/chatmesh/phase-3-report.md`
- `docs/chatmesh/phase-3-results/{gateway-load,http-load,core-bench,infrastructure-snapshot}.json`
