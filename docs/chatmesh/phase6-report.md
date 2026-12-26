# ChatMesh Phase 6 Report — Connection Exhaustion, CI and Merge Readiness

Date: 2026-12-24
Branch: `feat/chatmesh`
PR: https://github.com/hackerlemonaru/clgwalamatch-web/pull/3 (draft)
Resumed from: `7e682dbecdd8c436d946ad3e77e3700458b52d36`
Staging deployment preserved: `dpl_Ca28Ji9CySpSFC72L5FUUN96wuJq` (`b247a06`) at `https://chatmesh-staging-cloud.vercel.app`

**Release verdict: NO-GO for closed beta and production. Do not merge or promote without owner approval.**
No production records were touched, no paid services were added, and the existing `sin1` staging deployment was not replaced.

## Gate summary

| Area                        | Status                      | Evidence                                                                                                                                                                     | Remaining gap                                                                                                                                 |
| --------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Task 1 CI                   | PASS                        | GitHub Actions runs `51606351890` on `e2a6909` and `51609663405` on `75ec211`: typecheck, ESLint, all unit + integration tests, build, production dependency audit all green | None for CI at `75ec211`                                                                                                                      |
| Task 2 Neon pooling         | PARTIAL / verified in probe | Pooled URL selection, pool caps 2, `prepare:false`, pooled staging probe passed                                                                                              | New pooled runtime not deployed to staging alias; Vercel env keys not changed                                                                 |
| Task 3 B107–B110            | PASS in code and CI         | Lifecycle integration tests pass in CI                                                                                                                                       | No deployed runtime lifecycle observation on Vercel                                                                                           |
| Task 4 Instrumentation      | PARTIAL                     | Adapter/registry counters, SQLSTATE classification, request IDs, staging `pg_stat_activity` probe                                                                            | 50-user 5xx SQLSTATE still not captured from Vercel logs                                                                                      |
| Task 5 Provider integration | AUDITED, NOT EXPANDED       | Read-only staging registry audit                                                                                                                                             | Supabase project 3 not registered; 3 other Neon accounts not approved capacity; quota not verified live                                       |
| Task 6 Load and soak        | NOT COMPLETED               | Writer-DB verification harness added                                                                                                                                         | 2/5/10/25/50 stages, repeats, 100/200/500 and 60-min soak not run on new code                                                                 |
| Task 7 Feature closure      | PARTIAL                     | Stale checkpoint investigation fixed tooling false positive; `conv-1f` resolved                                                                                              | One residual writer-integrity finding; OAuth, physical media, backup/restore, browser memory, outbox fairness, quota simulation not completed |
| Task 8 ComputeMesh          | CODE READY, NOT DEPLOYED    | Bounded batch task status + soak reporting update                                                                                                                            | Not deployed to NOVA; soak not rerun; phone small-task offloading stays disabled                                                              |
| Task 9 PR readiness         | IN PROGRESS                 | This report + PR body update                                                                                                                                                 | Merge/soak gates remain open                                                                                                                  |

## Task 1 — GitHub CI

- `.github/workflows/ci.yml` provisions isolated `postgres:16` as a service container.
- CI creates a disposable loopback test database, runs migrations through `scripts/chatmesh/ci-prepare-test-db.ts`, sets `TEST_DATABASE_URL=postgres://cwm:cwm@127.0.0.1:5432/cwm_test` and `DATABASE_POOL_MAX=2`, then runs the full test suite.
- `vitest.global-setup.ts` fails closed in CI if `TEST_DATABASE_URL` is missing, non-loopback, or not migrated (`provider_nodes` absent). No required suite is skipped in CI.
- Eight database suites that previously failed with empty URL now run against the disposable CI database. Report-writing tests use `/tmp/chatmesh-test-artifacts` in CI instead of missing `.secrets`.
- Run `51606351890` (commit `e2a6909`): `typecheck · lint · test · build` passed in 3m51s, including the production dependency audit. Follow-up run `51609663405` (commit `75ec211`) also passed all steps. Local `pnpm exec tsc --noEmit` and targeted checks pass.
- No production credentials are used and no Neon quota is consumed by routine CI.

## Task 2 — Neon connection pooling

Code:

- `lib/chatmesh/dbmesh/connection-url.ts` selects and validates pooled runtime URLs.
- Runtime control DB uses `DATABASE_POOL_URL` when set; mesh nodes use `CHATMESH_DB_POOL_URLS` JSON map, `config.pooledDatabaseUrlEnv`, or name-mapped `CHAT_NEON_POOLED_DATABASE_URL_2`, `CHAT_NEON_POOLED_DATABASE_URL_3B`, `CHAT_NEON_POOLED_DATABASE_URL_3`.
- Direct URLs remain for migrations, backups/restores, scripts, replication requiring direct sessions, and session-scoped operations.
- Runtime control pool defaults to `max=2` (clamped 1–10), idle timeout 60 s; mesh adapters default `maxPool=2`; `prepare:false` and `application_name` are set.
- Staging control, mesh A2 and mesh A3B direct and derived `-pooler` endpoints were verified read-only: all connected to the same database; baseline `pg_stat_activity` had 6 total (5 idle, 1 active), not 84 idle.

Controlled staging `pg_stat_activity` probe (read-only `select 1` / `pg_backend_pid`, no writes):

- Baseline: 6 connections (5 idle, 1 active, 0 idle-in-transaction), `max_connections=112`.
- Pooled endpoint, 8 clients × `max=2` × 4 concurrent queries = 32 concurrent requests: only **2 distinct server backend PIDs** observed; `pg_stat_activity` reached 8 total (7 idle, 1 active), 0 idle-in-transaction. After all 8 app clients closed, Neon pooler retained 2 idle server backends (pooler-managed warm connections), not 16.
- Direct endpoint, same 8 clients × `max=2`: **16 distinct server backend PIDs**, 24 total connections during the run (23 idle, 1 active); after close, simulated direct backends dropped to 0.
- Latencies include Neon cold-start effects and are not a capacity claim: pooled sequential p50 165 ms / p95 2,674 ms, concurrent p50 197 ms / p95 1,825 ms; direct sequential p50 162 ms / p95 1,618 ms, concurrent p50 162 ms / p95 1,793 ms.
- SQLSTATE classification was verified: invalid UUID → `pg:22P02:invalid_text_representation`; `53300` → `pg:53300:too_many_connections`; `08006` → `connection:08006`; statement timeout → `statement_timeout`.
- Evidence file (gitignored): `.secrets/connection-instrumentation-p6.json`.

Not done: no Vercel env keys were changed and the staging alias still runs the older `b247a06` deployment with direct URLs. Pooled endpoints are compatible, but runtime pooling on Vercel is not yet deployed or measured there.

## Task 3 — DatabaseMesh pool lifecycle (B107–B110)

Implemented in `lib/chatmesh/dbmesh/app-router.ts`, `adapters.ts`, `instrumentation.ts` and committed through `e2a6909`:

- **B107:** initial registry version and refresh use the same filtered chat-store rows and a stable `contextKey` hash of effective nodes/URLs/pool caps.
- **B108:** identical adapters (same id/url/maxPool) are reused; replaced/removed adapters stop accepting work, drain tracked in-flight transactions, then close; failed context builds close newly created adapters; credential/URL replacement does not leak sockets.
- **B109:** registry refresh is single-flight; rejected initialization is cleared so a later refresh can recover.
- **B110:** runtime pool defaults, idle timeout, `prepare:false` and `application_name` applied without unsupported driver APIs.
- `registry-lifecycle.test.ts` covers unchanged refresh, realtime-only update, compute-only update, simultaneous refresh, node removal, credential replacement, pool limit change, failed refresh recovery and in-flight transaction draining; passed in CI run `51606351890`.

## Task 4 — Connection instrumentation

- Adapter stats and registry counters: `lib/chatmesh/dbmesh/instrumentation.ts` and `adapters.ts` expose created/reused/retired adapters, registry refresh counts, tracked transactions, drain state and pool stats.
- `lib/chatmesh/observability/request-trace.ts` classifies SQLSTATE/connection/timeout errors; inbox route emits request traces with correlation IDs.
- `lib/chatmesh/core/service.ts` now attaches a generated request ID, `sqlErrorClass` and `connectionExhaustion` flag to send/edit/delete/receipt/sync/history failure logs.
- Staging `pg_stat_activity` states were inspected read-only during controlled probes (see Task 2). No unknown connections were terminated and no production database was modified.
- The confirmed root cause of the historical 50-user 5xx is still **not proven**: Vercel runtime log retrieval timed out (`VERCEL_GET_DEPLOYMENT_LOGS2`), and failure samples only showed generic `UNAVAILABLE`. Connection exhaustion is suspected from 84 idle direct connections vs `max_connections=112`, not confirmed by SQLSTATE from that run.

## Task 5 — Provider integration

Read-only staging registry audit (`.secrets/providers-audit-p6.json`):

| Provider | Healthy + approved + verified                         | Other nodes                                                                                                                                     |
| -------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Ably     | `ably-clgwalamatch-1`, `ably-clgwalamatch-2` (2 apps) | —                                                                                                                                               |
| Neon     | `neon-chatmesh-a2`, `neon-chatmesh-a3b` (2 nodes)     | `neon-clgwalamatch-dev` new/unapproved; `neon-renu-dalal-account` and `neon-ymca` new, unapproved, unverified                                   |
| Supabase | `supabase-clgwalamatch-realtime` (1 project)          | `supabase-sih-inactive`, `supabase-tracker-inactive` new/unapproved/unverified; project 3 has env keys but no approved/registered provider node |
| Other    | R2 media, ComputeMesh phone healthy/approved          | Cloudflare DO nodes and laptop gateway are new/unapproved                                                                                       |

Only healthy, owner-approved and verified nodes were counted as capacity: 2 Neon nodes, 2 Ably apps, 1 Supabase project. Registered, inactive, unapproved or unverified nodes were not counted. Provider replacement, draining, quota-aware placement and recovery remain covered by existing tests; no live quota-exhaustion or provider-swap run was performed, and Supabase project 3 was not integrated in this phase.

## Task 6 — Load and stability

Not completed on the corrected code. The staging alias cannot be replaced without risk to the preserved `sin1` deployment; the Vercel preview for `e2a6909` is protected (HTTP 302), so the new runtime cannot be load-tested through it. There is no running local Postgres/Docker in this environment.

- Historical 50-user run on `b247a06`: 1,548 attempted, 1,049 OK, 463 HTTP 5xx, 36 other failures; failure samples were generic `UNAVAILABLE` around 11:11:52Z with no SQLSTATE.
- `scripts/chatmesh/final-load.ts` now supports `--writer-urls` / `FINAL_LOAD_WRITER_URLS` to verify committed messages on writer databases (per-stage/client prefix, duplicates, sequence gaps, stream mismatch, events, delivered/read receipts, inbox rows, outbox, replication captures/state, connection counts) instead of only the control DB. It typechecks and lints but was **not executed** against staging.
- `.secrets/cloud-load-staged.mjs` passes the staging writer direct URLs from `.env.local` to this harness, ready for an approved staging run.
- 2/5/10/25/50 stages were not rerun on the new code; the 50-user stage was not repeated; 100/200/500 were not attempted; the 60-minute application soak was not run.

Capacity forecast: no promotion forecast is valid until repeated 50-user stages and the soak pass on the corrected runtime with writer-DB verification. Existing free-tier risk bands for 100/250/500 DAU remain provisional. The new pooled control probe shows backend multiplexing (2 backends for 32 concurrent requests), which supports the conservative pool cap of 2 per runtime instance, but does not by itself prove production capacity.

## Task 7 — Feature closure

- **Stale replication checkpoint investigation:** the distributed-integrity checker compared target checkpoints with `max(id)` of remaining `replication_changes` rows. B75 safe log retention prunes acknowledged rows, so checkpoints legitimately exceed that value when the log has been pruned. Fixed `scripts/chatmesh/distributed-integrity.ts` and `lib/chatmesh/dbmesh/distributed-integrity.ts` to use the `replication_changes_id_seq` last value as the log high-water mark, with unit coverage (`writerChangeHighWaterMark`).
- Read-only staging rerun after the fix: 132 placements, 2 nodes, 195 conversations, 189 replica checks, **1 failure** (previously 188 tooling false positives plus old `conv-1f` finding). `conv-1f` now passes: writer A2 epoch 8, target A3B checkpoint `source_epoch=8`, `checkpointWithinWriterLog=true`, data matches. The stale epoch finding is resolved in current metadata.
- The one remaining open finding is real historical staging data: conversation `7c0a5d1e-3b2f-4c4a-9d8e-1f2a3b4c5d6e` on writer A2 has 7 messages but 10 `message.created` events (3 orphan created events), created 2026-12-23 11:09–11:10 UTC during the historical 50-user load-test window. It was not modified or deleted. This is an open writer-integrity finding and staging is not clean.
- **Not completed this phase:** cloud browser provider-switching tests; Google OAuth owner-assisted callback; physical microphone/camera test; distributed backup/restore verification; browser memory leak/cache bounds; outbox fairness/stale hint cleanup verification; controlled provider failure and quota-exhaustion simulation.
- DatabaseMesh failover remains control-plane endpoint discovery / verified target switching; no automatic writer promotion was enabled. Promotion still requires verified fencing, baseline/checkpoint, schema, capacity and health gates.
- Migration rehearsal: CI applies all migrations to a fresh disposable `postgres:16` database on every run (passed in `51606351890`); no migration was run against staging or production in this phase.

## Task 8 — ComputeMesh

- Small-task phone offloading remains disabled and is not treated as a release gate for a cloud-only release.
- Added bounded status lookup: `services/nova/computemesh-core.mjs` `getTasks(ids)` (dedupe, validate, daemon max cap) and authenticated `POST /tasks/status` in `services/nova/chatmesh-computemesh.mjs` (1–200 IDs), falling back to per-task status only when needed.
- `lib/chatmesh/computemesh/scheduler.test.mjs` batch lookup test passes (6/6 in the focused run).
- `.secrets/soak-1h.py` (gitignored) updated to verify terminal task results in bounded batches of 100 and drain with `POST /tasks/status`, reporting `prunedMissing`, `unresolved`, `batchStatusCalls`, `errorCount`; duplicate result key cleaned up.
- Not deployed to NOVA; physical soak was not rerun. Existing phone remains an optional independent recovery/coarse compute node, untouched.

## Task 9 — PR readiness and runbook

Draft PR #3 body is updated to this phase's status. Merge/promotion gates:

1. CI green on the pushed branch tip (including this report and follow-up code).
2. Deploy the corrected runtime to a testable staging candidate without replacing the preserved `sin1` alias until approved, configure pooled runtime env vars (`DATABASE_POOL_URL` / `CHATMESH_DB_POOL_URLS` or name-mapped pooled keys) while keeping direct keys for migrations/backups, then repeat 2/5/10/25/50 stages at least three times with writer-DB checks and a 60-minute soak.
3. Capture actual runtime logs with SQLSTATE/request IDs for any 5xx; capture `pg_stat_activity` during load.
4. Resolve or formally accept the residual `7c0a...` writer-integrity finding and verify provider quota before any 100+ stage.
5. Owner explicitly approves promotion. Do not merge or deploy production before these gates pass.

Cutover outline (not executed):

- Pre-cutover: direct-URL backup/restore verification, schema migration on direct endpoint with migration lock, verify migration applied on control and every writer, confirm pooled env URLs and pool cap 2, keep direct URLs configured for migrations/backups/replication/session work.
- Cutover: promote only the approved build, smoke-test auth/inbox/send/receipts, confirm request IDs/SQLSTATE logs and connection counts, run writer-DB verification.
- Rollback: redeploy the previously known-good staging deployment (`dpl_Ca28Ji9CySpSFC72L5FUUN96wuJq` / `b247a06`), remove pooled runtime overrides if they caused failures, keep forward-compatible schema (no destructive down-migration without review), and verify control + writers again.

## Verification commands run

- `pnpm exec tsc --noEmit` — PASS
- `pnpm exec eslint` on changed TS/JS files — PASS
- `pnpm exec vitest run lib/chatmesh/computemesh/scheduler.test.mjs` — 6 passed
- `pnpm exec vitest run lib/chatmesh/dbmesh/distributed-integrity.test.ts` — 4 passed
- Focused chat test file skipped without local DB (11 skipped / 6 passed), CI ran all DB suites green in `51606351890`
- Read-only staging probes: pooled URLs, connection states, provider registry, distributed integrity, checkpoint probe (no mutations)
