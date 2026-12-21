# Neon Compute Measurements — Phase 4B

Date: 2026-12-21. Raw evidence: `.secrets/neon-ops-check.json`,
`.secrets/neon-compute-measurements.json`, `.secrets/neon-feature-queries-*.json`.
Provider `consumption_history` API returned 404 on Free; no unavailable telemetry
is reported as zero.

## Endpoint configuration and genuinely idle behavior (measured)

- Both staging endpoints (`ep-jolly-wind-bip53ioc` A2, `ep-dawn-hill-biswjdz5` A3B):
  `autoscaling_limit_min_cu = 0.25`, `autoscaling_limit_max_cu = 0.25`,
  `suspend_timeout_seconds = 0` (Neon default 5-minute autosuspend).
- A2: last active `08:35:31Z` → `suspend_compute finished 08:40:46Z` (315 s);
  endpoint state **idle** at capture `08:46:38Z`.
- A3B: last active `08:33:16Z` → `suspend_compute finished 08:40:46Z`;
  endpoint state **idle** at capture.
- A genuinely idle database suspends; passive `GET /api/readyz` issues **0 DB
  queries** by design (probe only with `?probe=1`), and no continuous outbox poll
  runs against Neon (adaptive worker idle backoff / `--once` timer).

## Active duration and consumption (measured intervals)

| Endpoint | Active intervals (UTC, 2026-12-21)                                                                                                                     | Active min | Active h | CU-hours at 0.25 CU |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------: | -------: | ------------------: |
| A2       | 06:00:36–06:06:47, 06:39:42–06:47:31, 07:28:23–08:12:01, 08:12:48–08:40:46                                                                             |      85.60 |    1.427 |               0.357 |
| A3B      | 06:00:38–06:06:46, 06:39:45–06:47:31, 07:28:27–07:34:02, 07:34:10–07:45:32, 07:50:24–07:55:32, 08:00:53–08:12:02, 08:12:51–08:30:31, 08:33:02–08:40:46 |      72.54 |    1.209 |               0.302 |

These intervals include Phase 4B setup, live failover drill and verification
traffic; they are **measured** from provider operations, not billing invoices.

## Feature query attribution (measured on local execution paths via `lib/db/metrics.ts`)

| Feature                       |     Queries measured | Path measured                                                                                        |
| ----------------------------- | -------------------: | ---------------------------------------------------------------------------------------------------- |
| Authentication                |                    6 | `/api/auth/sign-in/email`                                                                            |
| Profile browsing              |                    1 | Discover `loadViewer`                                                                                |
| Matchmaking                   |                    2 | Discover `discoverBatch` (ready viewer)                                                              |
| Inbox                         |                    3 | `/chat`                                                                                              |
| Message sending               |                   14 | `POST /api/chatmesh/messages`                                                                        |
| Message recovery              |                    3 | `GET /api/chatmesh/sync`                                                                             |
| Delivery/read receipts        |                   15 | `POST /api/chatmesh/receipts`                                                                        |
| Typing indicators             |                    1 | `publishTypingHint` idle path (no active sessions)                                                   |
| Session lease registration    |                    4 | `POST /api/chatmesh/realtime/session/allocate` (no eligible provider path; includes provider lookup) |
| Session revocation validation |                    1 | `POST /api/chatmesh/realtime/validate` (valid node secret, invalid token)                            |
| Quota collection              |                    1 | `scripts/chatmesh/collect-quota.ts` with no provider nodes (0 samples)                               |
| Provider routing              |                    1 | `eligibleRealtimeNode` admission lookup                                                              |
| Outbox processing             |                   10 | `outbox-worker --once` (2 failed deliveries, no adapters)                                            |
| Backups                       |                  127 | checkpoint backup: 3,989 rows, 14 critical checksums, 2,956 bytes encrypted                          |
| Health checks                 | 2 active / 0 passive | `/api/readyz?probe=1` vs `/api/readyz`                                                               |

HTTP route measurements: `.secrets/neon-feature-queries-http.json`,
discover/extra: `.secrets/neon-feature-queries-discover.json`,
`.secrets/neon-feature-queries-extra.json`, scripts: `.secrets/metrics-*.json`.
An additive `/api/chatmesh/metrics` route exists but returns 404 unless
`CHATMESH_METRICS_TOKEN` is configured and requires that bearer token.

## Monthly scenario model (estimated from measured suspend rule, 0.25 CU fixed)

Deterministic simulation in `.secrets/neon-scenario-model.mjs`: each session
keeps compute active until 5 min after its last query, matching the measured
315 s suspend lag. Free-plan budget used in the capacity report: 100 CU-hours/
project/month; safe reserve 25% = 75 CU-hours (300 active h at 0.25 CU).

| Scenario                                                | Sessions/day | Active h/day | Active h/month |                        CU-h/month | Within 100 free | Within 75 reserve |
| ------------------------------------------------------- | -----------: | -----------: | -------------: | --------------------------------: | --------------- | ----------------- |
| Light: 100 DAU (3 sessions × 90 s over 8 h)             |          300 |         8.08 |          242.5 |                              60.6 | Yes             | Yes               |
| Moderate: 250 DAU (4 × 150 s over 10 h)                 |        1,000 |        10.12 |          303.4 |                              75.9 | Yes             | **No (0.9 over)** |
| Heavy: 500 DAU (5 × 240 s over 14 h)                    |        2,500 |        14.14 |          424.3 |                             106.1 | **No**          | **No**            |
| Stress: 500 concurrent, 10-min run + 5-min suspend tail |            — |            — |              — | 0.0625 per run (1.25 for 20 runs) | Yes             | Yes               |

Interpretation: at fixed 0.25 CU, active hours are the only compute-hour driver
until CPU saturation. Light 100 DAU fits with reserve; moderate 250 DAU is at
the reserve boundary; heavy 500 DAU needs two projects/accounts or lower active
window. Concurrency at 500 is a latency/throughput stress question, measured
separately in `soak-test-results.md`.

## Replication / standby impact (measured endpoints)

- Both Neon projects expose exactly one `read_write` compute endpoint each;
  no `read_replica` or standby compute endpoints exist and none were created.
- DatabaseMesh is application-level snapshot copy across separate Neon projects:
  one full A↔B drill keeps both 0.25 CU computes active ~135 s total and adds
  ~0.0094 CU-hours per project — negligible versus 100 CU-hours/month.
- Native Neon read replicas/standbys were not enabled; if enabled they would add
  independent compute consumption and must be re-measured.

## Corrected capacity categories

| Category                       | 0.25 CU staging endpoint                                                          | Notes                                     |
| ------------------------------ | --------------------------------------------------------------------------------- | ----------------------------------------- |
| Theoretical                    | 400 active h/project/month at 100 CU-h                                            | Provider-free-plan arithmetic; no reserve |
| Provisioned                    | 0.25 CU fixed (min=max), 2 staging projects A2/A3B (plus existing dev project)    | 3 Neon accounts exist                     |
| Operational                    | Healthy, 18 migrations, 54 tables, verified via live drill                        | Production not enabled                    |
| Safe allocatable after reserve | 75 CU-h = 300 active h/month = 10 h/day per project                               | Deduct 25% reserve                        |
| Failover-verified              | A2↔A3B logical failover with 53-table snapshot copy, fencing, recovery to epoch 4 | RPO daily ≤24 h; not PITR                 |
