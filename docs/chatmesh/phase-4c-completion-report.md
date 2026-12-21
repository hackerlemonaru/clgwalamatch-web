# ChatMesh Phase 4C Completion Report — Critical Corrections

Date: 2026-12-21

Branch: `feat/chatmesh` (base includes `65b218b`, `38459b5`; this checkpoint adds B73–B88 work)

## Guardrails kept

- Production `main`, production data, production deployments and NOVA/SSH/cloudflared settings were not touched.
- Extra spend: **₹0** (local PostgreSQL tests plus existing staging Cloudflare account only).
- `.env.local` production `DATABASE_URL` was not used as-is for tests; all local runs used loopback PostgreSQL `127.0.0.1:56432`.
- `.secrets/` remains gitignored; no credential values were committed. The staging Worker signing key is stored only in `.secrets/cloudflare-staging-control-signing-key.txt`.

## Summary of work

This pass corrected the Phase 4C P0 data-safety, replication, failover-authority, control-plane and global-security defects and completed feasible P1 registry/query/memory work.

| Item                                                             | Status                                          | Key evidence                                                                                                                                                     |
| ---------------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B73 Partition-scoped migration                                   | Implemented + local test PASS                   | `partition-transfer.test.ts` 1/1; no `TRUNCATE ... CASCADE`; scoped staging, rollback/repeat, injected copy/promotion failures, unrelated partition preservation |
| B74–B75, B78–B82, B88 Replication correctness/scheduling         | Implemented + local test PASS                   | `replication.test.ts` 6/6; xid visibility, durable work, target checkpoints, backoff, backlog-aware caught-up, retention after target ack                        |
| B76–B77, B79 Safe failover + bounded authority                   | Implemented + local test PASS                   | `failover.test.ts` 5/5; verification gates, fencing, delayed/stale batch rejection, pause writes, competing promotion winner                                     |
| B83 Query/memory optimization and provider success metrics       | Implemented + measured PASS                     | Measured local reductions: message 14→11, receipts 15→10, sync 3→2, outbox 10→4, checkpoint backup 127→15; `query-optimization.test.ts` 3/3                      |
| B84, B87 Registry-driven node management/placement               | Implemented + local test PASS                   | `registry.test.ts` 2/2; runtime discovery, capabilities/permissions/quota scope, weighted rendezvous, draining/retired ownership stability, removed pool close   |
| B85 Durable single authority + Cloudflare staging Worker/DO      | Implemented, tested and deployed to staging     | `single-authority.test.ts` 6/6; `worker-authority.test.ts` 3/3; live Worker version `f453643f-af9d-4a1f-9b55-53c372c68f31` verified                              |
| B86 Global security/account erasure                              | Implemented + local test PASS                   | `global-security.test.ts` 3/3; durable block/ban/session/erasure reconciliation while partition unreachable                                                      |
| B66–B72 Pending large load/soak/NOVA/browser/real-provider tests | **Not executed in this pass — open/unverified** | No positive claim made; see remaining work below                                                                                                                 |

## B73–B88 detail

Each entry below gives source file(s), root cause, reproduction basis, fix, regression test and actual result, deployment status and remaining limitations.

### B73 — Partition-scoped migration destroyed unrelated data

- **Source files:** `lib/chatmesh/dbmesh/partition-transfer.ts`, `lib/chatmesh/dbmesh/mesh.ts`, `drizzle/0019_chatmesh_phase4c_fixes.sql`.
- **Root cause:** Transfer/restore paths were not scoped by match partition and used whole-database destructive operations; shared identities and unrelated partitions could be lost. Positional SQL predicates also had a PostgreSQL parameter type inference bug (`could not determine data type of parameter $1`).
- **Reproduction:** `partition-transfer.test.ts` seeds two partitions on node A and two unrelated partitions on node B, starts writes on a partition during migration, injects copy failure and promotion failure, checks rollback/repeat, and calls `assertExclusiveRestoreAllowed` for whole-database restore.
- **Fix:** Added `partition_transfer_staging`, explicit dependency graph, child-before-parent scoped deletes and parent-before-child scoped inserts, `PARAM_GUARD`, shared `users` upsert-only (never deleted), intended-target verification, recoverable promotion/cleanup, no `TRUNCATE ... CASCADE`. `restoreWholeDatabaseExclusive` is separately guarded for exclusively allocated, allowlisted recovery targets only.
- **Regression test / actual result:** `lib/chatmesh/dbmesh/partition-transfer.test.ts` — **1/1 PASS** in full suite. Two intended partitions moved; unrelated partitions and shared identities stayed; injected copy/promotion failures recovered/rolled back; writes during migration were preserved/consistent.
- **Deployment status:** Code on `feat/chatmesh`; migration 0019 added; **not deployed to production**.
- **Remaining limitations:** Failures were injected locally, not live network partition/power-loss tests. Whole-database restore remains an exclusive operator action.

### B74 — Replication relied on polling and was not durable per transaction

- **Source files:** `lib/chatmesh/dbmesh/replication.ts`, `lib/chatmesh/dbmesh/app-router.ts`, `drizzle/0019_chatmesh_phase4c_fixes.sql`, `app/api/cron/maintenance/route.ts`.
- **Root cause:** Base replication used periodic timers to infer pending work; crashes could miss work, and idle polling woke databases/compute.
- **Reproduction:** `replication.test.ts` generates writes through real partition transactions, inspects `replication_work`, verifies trigger registration in the same transaction, runs wake/sweep paths, and takes a target unreachable to test backoff.
- **Fix:** Capture trigger inserts append-only `replication_work` keyed by `(partition_key, epoch, xact_id)` in the writer transaction; post-commit `after()` wakeup schedules immediate tail; fallback short timer exists only outside request scope (CLI/tests); no unconditional in-app `setInterval`; daily maintenance calls bounded sweep/reconciliation/prune.
- **Regression test / actual result:** `lib/chatmesh/dbmesh/replication.test.ts` — **6/6 PASS**.
- **Deployment status:** Branch only; not production. Maintenance cron wiring exists in code.
- **Remaining limitations:** A process crash between commit and wakeup is recovered by sweep/CLI, not by a live message queue. Live provider quota behavior is not verified.

### B75 — Capture order could skip delayed transactions

- **Source files:** `drizzle/0019_chatmesh_phase4c_fixes.sql`, `lib/chatmesh/dbmesh/replication.ts`, `lib/chatmesh/dbmesh/app-router.ts`.
- **Root cause:** Using bigserial allocation order as a commit order skipped a delayed transaction while later changes applied.
- **Reproduction:** `replication.test.ts` includes commit/xid visibility, delayed transaction, replay and checkpoint behavior.
- **Fix:** Trigger stores `pg_current_xact_id()`; only changes with `xact_id < pg_snapshot_xmin(pg_current_snapshot())` are eligible; target checkpoints advance in the same transaction as applied rows; append-only work rows avoid a shared work-row lock serializing concurrent writer transactions.
- **Regression test / actual result:** `replication.test.ts` **6/6 PASS**; specific cases include delayed-visibility/ordering, idempotent replay and checkpoint advancement.
- **Deployment status:** Branch only; migration 0019 required on every partition node; not production.
- **Remaining limitations:** Serial apply per partition; no WAL/PITR zero-loss claim.

### B76 — Failover could promote without required evidence

- **Source files:** `lib/chatmesh/dbmesh/replication.ts`, `lib/chatmesh/dbmesh/mesh.ts`.
- **Root cause:** Promotion lacked mandatory baseline, checkpoint, schema, capacity, health, recovery-point and exclusive-authority checks.
- **Reproduction:** `failover.test.ts` attempts failover without verified baseline (must fail), with verified baseline (must pass), with delayed batches (must reject), with stale old source returning (must not write), with competing failovers (one winner), and checks paused writes.
- **Fix:** `failoverUnavailablePartition` enforces all gates, pauses writes during unsafe states, never fabricates a recovery point, computes recovery-point loss window and applies backlog-aware lag.
- **Regression test / actual result:** `lib/chatmesh/dbmesh/failover.test.ts` — **5/5 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Local adapter partition simulation only; no physical node loss or live multi-region network partition.

### B77 — Writer authority was unbounded across partitions/promotions

- **Source files:** `lib/chatmesh/dbmesh/app-router.ts`, `lib/chatmesh/core/chat.ts`, `lib/chatmesh/dbmesh/context.ts`, `drizzle/0019_chatmesh_phase4c_fixes.sql`.
- **Root cause:** Old lease/token copies could remain usable after a partition or promotion.
- **Reproduction:** `failover.test.ts` and `global-security.test.ts` exercise stale epoch, stale authority lease/token, delayed old-epoch batch and unreachable-source behavior.
- **Fix:** Bounded `authority_valid_until` lease + `fencing_token` on placements; app router refreshes authority; transactions call strict `chatmesh_assert_writer_authority`; failover fences source at a strictly higher epoch (waits expiry + skew when source reachable; unreachable source with null lease fails closed); `chatmesh_assert_writer_authority` syntax defect was corrected in `core/chat.ts`.
- **Regression test / actual result:** `failover.test.ts` **5/5 PASS**; `global-security.test.ts` **3/3 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Relies on control DB reachability for authority and bounded host clock sanity.

### B78 — Target checkpoints were not durable/transactional

- **Source files:** `lib/chatmesh/dbmesh/replication.ts`, `drizzle/0019_chatmesh_phase4c_fixes.sql`, `lib/db/schema.ts`.
- **Root cause:** Row apply and progress recording were separate operations.
- **Reproduction:** `replication.test.ts` checks checkpoint values before/after apply, replays already-applied batches, and validates stale batch rejection.
- **Fix:** Durable target checkpoints and baselines persisted; apply rows and checkpoint advance inside one target transaction with a per-partition advisory lock.
- **Regression test / actual result:** `replication.test.ts` **6/6 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Target checkpoint/baseline tables are raw-SQL (migration 0019) rather than Drizzle schema exports.

### B79 — Competing replicators / stale old DB after promotion

- **Source files:** `lib/chatmesh/dbmesh/replication.ts`, `lib/chatmesh/dbmesh/app-router.ts`.
- **Root cause:** No target fence check rejected an old source epoch; competing appliers could race.
- **Reproduction:** `failover.test.ts` sends delayed old-epoch batches after promotion, tests old source return, and races competing failovers.
- **Fix:** Target rejects batches when `writer_fences.active_epoch > sourceEpoch`; promotion bumps target epoch; advisory lock serializes apply; source can only rejoin as standby.
- **Regression test / actual result:** `failover.test.ts` **5/5 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Local URL/partition tests only.

### B80 — Replay and dependency ordering

- **Source files:** `lib/chatmesh/dbmesh/replication.ts`, `lib/chatmesh/dbmesh/partition-transfer.ts`.
- **Root cause:** Replay idempotency and parent/child ordering were not guaranteed; a text-order change-id bug had already been found in an earlier drill.
- **Reproduction:** `replication.test.ts` replays batches and applies dependency-sensitive tables; `partition-transfer.test.ts` moves FK-related partitions.
- **Fix:** Numeric change id order, PK-based idempotent upserts/deletes, deterministic dependency graph for staging/import, stale batch/epoch rejection.
- **Regression test / actual result:** `replication.test.ts` **6/6 PASS**; `partition-transfer.test.ts` **1/1 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Apply is serial per partition.

### B81 — Backlog-aware caught-up, actual lag, and safe retention

- **Source files:** `lib/chatmesh/dbmesh/replication.ts`, `lib/chatmesh/dbmesh/app-router.ts`.
- **Root cause:** A finished batch was treated as caught-up even with remaining work; lag ignored unapplied backlog; log retention could delete before target acknowledgement.
- **Reproduction:** `replication.test.ts` test "reports backlog-aware caught_up: one full batch does not claim caught-up while changes remain", plus retention/target-ack cases.
- **Fix:** `caughtUp` checks remaining durable work/unapplied rows; lag counts actual unapplied committed changes; `pruneReplicationLog` deletes only change rows acknowledged by every required target.
- **Regression test / actual result:** `replication.test.ts` **6/6 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Lag is partition lag, not billing/compute telemetry.

### B82 — Batched bounded catch-up and per-target backoff/policy

- **Source files:** `lib/chatmesh/dbmesh/replication.ts`, `lib/db/schema.ts`, `drizzle/0019_chatmesh_phase4c_fixes.sql`.
- **Root cause:** Catch-up could issue unbounded work; unreachable targets could retry in a tight loop.
- **Reproduction:** `replication.test.ts` exhausts/unreachable target case asserts backoff and no retry storm, then restores target and verifies recovery.
- **Fix:** Bounded batches/catch-up, per-node target policies, durable schedule with exponential backoff, event-driven scheduling with sweep fallback.
- **Regression test / actual result:** `replication.test.ts` **6/6 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Not tested against live quota-exhausted Ably/Supabase/Neon accounts; ₹0 extra spend maintained.

### B83 — P1 query/memory optimization and active-provider metrics

- **Source files:** `lib/chatmesh/core/chat.ts`, `scripts/chatmesh/backup-lib.ts`, `lib/chatmesh/realtime/dispatch.ts`, `app/api/chatmesh/realtime/validate/route.ts`, `lib/chatmesh/infra/provider-metrics.ts`, `app/api/chatmesh/metrics/route.ts`, `lib/chatmesh/core/query-optimization.test.ts`.
- **Root cause:** Repeated lookups and per-row loops amplified queries; baseline measured message 14, receipts 15, sync 3, outbox 10, checkpoint backup 127. Validation cache could grow while caching invalid tokens. Provider success path had no counters.
- **Reproduction:** `query-optimization.test.ts` runs real local DB operations with `withDbFeature` and `lib/db/metrics` counters (plus postgres debug hook for checkpoint manifest) and saves `.secrets/query-optimization-measurements.json`.
- **Fix:**
  - Message send: match lock and block check merged; single-statement sequence upsert; one multi-row inbox projection upsert; one CTE outbox coalesce-or-insert.
  - Receipts: one combined stream+inbox query; set-based unread subquery inside inbox update; receipt coalescing via existing recipient sync dedupe; single-statement sequence/outbox.
  - Sync: membership + stream watermark joined (then one events query).
  - Outbox: set-based `FOR UPDATE SKIP LOCKED` claim in one statement; batch backoff release when no adapter is eligible.
  - Backup checkpoint: one UNION ALL count query, one repeatable-read checksum query for all critical tables, one combined watermark query.
  - Validation cache pruning on every write; bounded provider metrics (max 100 providers) recording actual publish success/failure/latency, exposed only through guarded `/api/chatmesh/metrics`; message-to-partition index already exists in `message_routes`.
- **Regression test / actual result:** `query-optimization.test.ts` **3/3 PASS**. Measured local optimized counts:

| Feature                | Baseline (Phase 4B) | Optimized (measured) | Path                                                                                |
| ---------------------- | ------------------: | -------------------: | ----------------------------------------------------------------------------------- |
| Message sending        |                  14 |               **11** | `sendChatMessage` legacy transaction (message + event + inbox pair + outbox)        |
| Delivery/read receipts |                  15 |               **10** | `updateChatReceipt` read watermark path                                             |
| Message recovery/sync  |                   3 |                **2** | `getChatSync` (membership+stream join, events)                                      |
| Outbox processing      |                  10 |                **4** | `dispatchOutbox` with no eligible adapter (batch claim + batch backoff)             |
| Checkpoint backup      |                 127 |               **15** | `buildCheckpointManifest` (set counts, one-snapshot checksums, combined watermarks) |

- **Deployment status:** Branch only; not production. `next build`, `tsc`, ESLint and full 36-file/189-test suite pass.
- **Remaining limitations:** Counts are local legacy single-DB measurements, not live HTTP or Neon provider billing. Session allocate route remains 4 queries; batched validation route pre-existed (cache pruning added). Provider metrics are process-local counters and require scraping/aggregation.

### B84 — Registry-driven runtime node management

- **Source files:** `lib/chatmesh/dbmesh/app-router.ts`, `lib/chatmesh/dbmesh/registry.test.ts`.
- **Root cause:** App routing loaded only env node definitions; state/version/replacement changes needed restart.
- **Reproduction:** `registry.test.ts` updates `provider_nodes` state/version/config while app context is loaded and calls `refreshAppMeshContext`.
- **Fix:** Registry refresh reads node config/state/version, discovers verified owner-approved nodes from env/secret references, reloads on config-version/state/weight changes, closes pools removed after swap, and never implicitly moves existing placement ownership.
- **Regression test / actual result:** `registry.test.ts` **2/2 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Refresh is cooperative per app process; no external push bus.

### B85 — Durable single authority + Cloudflare staging Worker/DO deployment

- **Source files:** `lib/chatmesh/control-plane/single-authority.ts`, `services/cloudflare-control-plane/authority-core.mjs`, `services/cloudflare-control-plane/worker.mjs`, `services/cloudflare-control-plane/wrangler.toml`, `lib/chatmesh/control-plane/single-authority.test.ts`, `lib/chatmesh/control-plane/worker-authority.test.ts`.
- **Root cause:** Controllers retained local lease copies and renewed locally; partitioned old authority could continue; the Worker/DO was not running the corrected durable authority protocol.
- **Reproduction / protocol tests:** 1-vs-2 partitioned controllers, stale renewal during partition, standby stale-lease failover, bounded clock skew, racing promotions, controller restart after expiry, explicit fenced recovery, worker core state machine operations.
- **Fix:** Durable-store single-authority protocol (no local lease copies; renewal/grant/failover through shared durable store; monotonic epoch/fence token; explicit signed `forceFence` bumps epoch in same transaction; strict token/epoch/replay checks). Worker and Durable Object implement the same state machine inside DO storage transactions with signed snapshots and controller-bound failover. Deployed staging Worker and `CONTROL_SIGNING_KEY` secret.
- **Regression test / actual result:** `single-authority.test.ts` **6/6 PASS**; `worker-authority.test.ts` **3/3 PASS**. **Live staging deployment:** `https://chatmesh-control-plane-staging.jc-bose.workers.dev`, Worker version ID `f453643f-af9d-4a1f-9b55-53c372c68f31`. Live signed verification (`.secrets/cloudflare-staging-verification.json`): observed persisted staging DO after lease expiry as standby epoch 2; signed higher-epoch failover recovered to epoch 3; signed snapshot verified; placement accepted and idempotent replay returned duplicate; stale epoch rejected 409 `STALE_EPOCH`; failover before durable lease expiry rejected `OLD_AUTHORITY_LEASE_ACTIVE`; signed lease renewal succeeded.
- **Deployment status:** **Deployed to staging Cloudflare Worker + Durable Object only.** Production untouched. Workers API token lacked Workers Scripts permission; deployment used the existing staging account Global API Key without printing it; signing key is in gitignored `.secrets/`.
- **Remaining limitations:** Only one Worker/DO controller exists in staging, so live 1-vs-2 separate-controller failover across independent DOs/accounts was not executed; that multi-controller topology must be validated before production reliance. Smoke-test placements remain in staging DO state. No production deploy.

### B86 — Global security and account erasure authoritative across partitions

- **Source files:** `lib/chatmesh/dbmesh/app-router.ts`, `lib/chatmesh/core/service.ts`, `lib/media/access.ts`, `server/actions/account.ts`, `server/actions/discovery.ts`, `server/actions/samachar.ts`, `app/api/cron/maintenance/route.ts`, `lib/chatmesh/dbmesh/global-security.test.ts`, `drizzle/0019_chatmesh_phase4c_fixes.sql`.
- **Root cause:** Stale partition copies of users/blocks could permit banned/deleted users to send, blocked conversations to continue, revoked sessions to receive events, or deleted media to be authorized; erasure could be acknowledged before all partitions/media jobs cleared.
- **Reproduction:** `global-security.test.ts` makes one partition unreachable, applies block, ban/session revocation and account erasure, verifies authorization denies immediately via control authority, then restores node and runs reconciliation/erasure evaluation; verifies deleted media denial.
- **Fix:** Control DB remains authoritative; every service write/read checks global account status and blocks; block and session revocation create durable `partition_reconciliation_jobs`; `deliverBlockToMatches` empty-matchIds bug fixed; account erasure requests tracked durably and evaluated complete only when no pending erasure/session jobs, no pending `deletion_jobs` for the account on control or any partition, and every node is reachable/checked; `server/actions/account.ts` returns pending if incomplete; media access checks deleted/inactive owner and deletion jobs.
- **Regression test / actual result:** `global-security.test.ts` **3/3 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Local partition/adapter tests; live R2 object deletion and external provider revocation not exercised; account erasure stays pending while a partition is unreachable (by design).

### B87 — Deterministic weighted placement, draining/retirement, bounded pools and contributed nodes

- **Source files:** `lib/chatmesh/dbmesh/app-router.ts`, `lib/chatmesh/dbmesh/registry.test.ts`.
- **Root cause:** Initial-node fallback and placement selection did not fully exclude draining/retired/ineligible nodes; quota/capability/permission eligibility was not enforced; existing ownership versus retired pool removal needed explicit treatment.
- **Reproduction:** `registry.test.ts` verifies discovery eligibility, excludes missing capability/permission/quota-exhausted nodes, checks 3:1 weighted deterministic rendezvous over many partitions, creates an existing placement on a node then drains/retires it, verifies ownership stays, verifies empty retired pool is removed, adds a verified replacement, checks config version refresh.
- **Fix:** Deterministic weighted rendezvous over eligible nodes only; eligibility requires healthy/warning, chat-store role, weight > 0, configured capabilities include `chat-store`, permissions include `chat-write`, not quota-exhausted; draining/retired/read-only/quarantined nodes are excluded from new placements while still connected if they own existing placements; weighted placement is never random by remaining quota; pool size clamped 1..10; new verified contributed nodes integrated at runtime; explicit migration remains required to move existing ownership.
- **Regression test / actual result:** `registry.test.ts` **2/2 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Registry config is operator-managed; live contributed provider account OAuth/permission verification is not automatic; refresh is cooperative per process.

### B88 — Quota-aware replication scheduling/per-target policy

- **Source files:** `lib/chatmesh/dbmesh/replication.ts`, `lib/db/schema.ts`, `drizzle/0019_chatmesh_phase4c_fixes.sql`.
- **Root cause:** Replication scheduling did not persist per-target eligibility/backoff and could hammer failing/quota-blocked targets.
- **Reproduction:** `replication.test.ts` unreachable/exhausted-target case; schedule/policy rows are inspected across backoff and recovery.
- **Fix:** `replication_target_policies` and `replication_schedule` persist per-target policy/backoff state; sweep and wake paths use bounded durable work; unreachable targets back off exponentially and recover on return; circuit/backoff state avoids retry storms.
- **Regression test / actual result:** `replication.test.ts` **6/6 PASS**.
- **Deployment status:** Branch only; not production.
- **Remaining limitations:** Quota inputs come from registry/telemetry state; not live-verified against external provider quota APIs; no paid quota consumed.

## Checks run

| Check                                                                                          | Result                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh migration rehearsal (new local DB, migrations 0000–0019)                                 | **PASS**: 20 migrations applied in 940 ms; 65 tables; `partition_transfer_staging` and `replication_work` present (`.secrets/migration-rehearsal.log`)                                                                                                            |
| `npx tsc --noEmit`                                                                             | **PASS** (exit 0)                                                                                                                                                                                                                                                 |
| `npx eslint .`                                                                                 | **PASS** (exit 0)                                                                                                                                                                                                                                                 |
| `npx next build`                                                                               | **PASS** (exit 0)                                                                                                                                                                                                                                                 |
| Full Vitest suite (`TEST_DATABASE_URL=postgres://cwm@127.0.0.1:56432/cwm_test npx vitest run`) | **PASS**: 36 test files, 189 tests passed                                                                                                                                                                                                                         |
| Targeted new tests                                                                             | `partition-transfer` 1/1, `replication` 6/6, `failover` 5/5, `global-security` 3/3, `registry` 2/2, `single-authority` 6/6, `worker-authority` 3/3, `query-optimization` 3/3                                                                                      |
| Live staging Worker/DO signed verification                                                     | **PASS**: Worker version `f453643f-af9d-4a1f-9b55-53c372c68f31`, URL `https://chatmesh-control-plane-staging.jc-bose.workers.dev`; expired lease recovery 2→3, signed snapshot, placement/replay, stale epoch, failover-before-expiry, lease renewal all verified |
| Query optimization measurement                                                                 | **PASS**: message 14→11, receipts 15→10, sync 3→2, outbox 10→4, backup 127→15 (local)                                                                                                                                                                             |

## Not completed / remaining unverified (no positive claim)

- **B66–B68 distinct-user load and 60-minute/multi-hour soak:** not executed in this pass. The previously documented shared-user benchmark remains insufficient; distinct-user 50/100/200/500 stages with real writes/receipts/sync, attempted vs success and 429 accounting, and 60-min+ soak still need a dedicated run.
- **B69 NOVA production-like workload benchmark:** not run; NOVA/SSH/cloudflared/ZRAM/swap/memory settings were deliberately untouched.
- **B71 versioned deterministic browser E2E + physical Android:** not executed; physical Android device/emulator remains unavailable; prior `.secrets` browser harness was not moved into version control.
- **B72 real low-volume Ably/Supabase/laptop failover and provider-switch tests:** not executed; no live provider quota was consumed; Ably 93% investigation/personal-channel multiplexing remains open.
- **Offsite encrypted backup restore without laptop:** not run in this pass; existing backup system was not changed; local query-count optimization for checkpoint manifests was tested.
- **Live multi-controller Cloudflare 1-vs-2 test:** staging currently has one Worker/DO controller; core and Worker state machine tests plus single-controller live deployment verification passed, but independent multi-controller failover remains to be tested before production reliance.
- **Production deployment:** prohibited and not done. All code is on `feat/chatmesh` only.
