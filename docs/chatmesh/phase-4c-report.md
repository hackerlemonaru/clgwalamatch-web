# ChatMesh Phase 4C Report — Application Integration and Hardening

Date: 2026-12-21
Branch: `feat/chatmesh` (base `73266da`)
Checkpoint: `65b218b` (pushed) plus the final Phase 4C commit containing this report.

## Guardrails kept

- Production `main`, production records and production deployments were untouched.
- No paid infrastructure was added (additional spend ₹0).
- `.env.local` (`DATABASE_URL` points at production Neon) was never used as-is for local app/scripts/tests. All local runs overrode `DATABASE_URL` to the local embedded PostgreSQL control DB at `127.0.0.1:56432`.
- NOVA, SSH, cloudflared and existing laptop tuning were not modified.
- `.secrets/` remains gitignored; no credential values were committed.

## 1. P0 — Connect the actual application to DatabaseMesh (B63)

Implemented `lib/chatmesh/dbmesh/app-router.ts` as the shared application router with explicit modes:

- `CHATMESH_APP_MESH=1`: all chat business operations route to the partition's authoritative node with writer fence/epoch asserts. A routing error raises `MeshRouteError`; it never falls back to the control `DATABASE_URL`.
- Mesh disabled: documented legacy single-DB mode remains for non-mesh deployments.

Integrated call sites include conversation creation/provisioning, message send/edit/delete/hide, history, sync, delivery/read receipts, inbox projections (including new `GET /api/chatmesh/inbox`), outbox processing/claims, membership/mute/unmatch, blocking/unblocking, account deletion/media-key erasure, media authorization, and deletion jobs. Global identity, profiles, auth, discovery and blocks remain control-authoritative; only the two member user rows, match, stream and inbox rows are provisioned into a conversation partition (global data is not copied indiscriminately).

### Local HTTP acceptance (actual running Next server, unchanged across transfers)

Result: **21/21 PASS** (`.secrets/accept-4c.log`, local-only).

1. Disposable users created through Better Auth signup.
2. Conversation created/matched and first message sent over HTTP API assigned to node A, epoch 1.
3. Message committed on A (not control DB, not B); async replication reached B.
4. Ownership transferred A→B; same running server and same HTTP endpoint sent message 2; committed on B only.
5. Old epoch writer on A rejected by fence; no conflicting A write.
6. History, read receipts, sync and inbox verified on B.
7. Ownership transferred back B→A (epoch 4; post-fence accounting); message 3 acknowledged on A.
8. No acknowledged message lost: three messages with sequences `[1, 2, 4]` (sequence 3 is the `receipt.read` event), client IDs intact, receipts preserved.

During this work three real defects were found and fixed:

1. Raw Drizzle `sql` template did not serialize `Date` values for users provisioning; switched to typed Drizzle upsert.
2. Replication change query ordered by the text alias `id::text` lexicographically (`1,10,11,12,2,...`), breaking parent/child FK order; fixed to `order by replication_changes.id`.
3. Concurrent applier paths raced on first catch-up; added per-partition PostgreSQL advisory transaction lock and in-flight coalescing.

## 2. P0 — Unexpected database failure and recovery (B64)

Implemented trigger-based recoverable incremental change log (`drizzle/0018_chatmesh_phase4c.sql`) and `lib/chatmesh/dbmesh/replication.ts`:

- Changes captured per partition/epoch when routed transactions set `chatmesh.partition_key`/`writer_epoch`.
- Standby tailing applies changes in numeric id order with idempotent upserts/deletes; preserves message IDs, sequences, client idempotency keys, receipts, edits/deletions, erasure tombstones, session revocations and placement versions.
- Low-latency post-write tail trigger plus periodic background loop (`CHATMESH_REPLICATE_INTERVAL_MS`, default 5000 ms; local acceptance used 2000 ms).
- `failoverUnavailablePartition` and CLI `scripts/chatmesh/dbmesh-replicate.ts --failover` pause/avoid routing to the unavailable source via placement CAS and fence the target at an epoch strictly greater than every recorded placement/fence epoch. A bug where failover only exceeded placement epoch (not post-fence target epoch) was found in the drill and fixed.
- Replication is **asynchronous**. A committed write is synchronous on its authoritative writer; standby copy is eventual. Zero data loss is not claimed; RPO is bounded by the last replicated change and RTO by detection + failover time.

### Local unexpected-source-failure drill (measured)

Harness: `.secrets/recovery-drill.mjs` (local-only secrets dir), actual running app server with node A using a non-superuser role `cwm_mesh_app`; failure injected by `ALTER ROLE ... CONNECTION LIMIT 0` and terminating that role's backends (simulates quota/connection exhaustion and unreachable source), then restored. No remote database touched.

| Step                                       | Observed result                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Pre-failure write on A                     | 200, sequence 5                                                                                         |
| Async replication to B before failure      | reached B in 73 ms                                                                                      |
| Write during source outage                 | HTTP 503 `UNAVAILABLE` in 81 ms; B row count unchanged; no control fallback                             |
| Read during source outage                  | HTTP 500 (error, no fallback data)                                                                      |
| Fenced failover to B (`drain=false`)       | 1630 ms; placement writer B, epoch 6; `rpoBoundMs: 1466`                                                |
| Same running app write after failover      | HTTP 200 in 65 ms, sequence 6 on B                                                                      |
| History after failover                     | HTTP 200, 5 messages                                                                                    |
| Source restoration and catch-up as standby | replicated write reached A in 414 ms                                                                    |
| Final consistency                          | placement writer B epoch 6; A fence epoch 4 (< 6); A=5/B=5 messages; A received B write only as standby |

RPO/RTO conclusion: with the source available up to failure and replication healthy, measured async replication lag was 73 ms and no acknowledged message was lost in this drill. RTO from outage detection to resumed write was about 1.7 s local. This does **not** prove zero loss for writes that occurred after the last replicated change; worst-case RPO is replication interval/load dependent. Not executed live: revoked credentials, permanent source loss, failure mid-transfer copy, and WAL/PITR-level recovery.

## 3. P0 — Control-plane consistency (B65)

Added `lib/chatmesh/control-plane/single-authority.ts` and direct-endpoint tests `single-authority.test.ts`:

- One authoritative controller at a time, named in a renewable bounded lease.
- Every mutation checks controller identity, authority lease, strict authority epoch, signature, replay cache, and monotonic placement/version rules at the mutation endpoint.
- Standby rejects mutations (`NOT_AUTHORITY`); expired authority self-fences (`AUTHORITY_LEASE_EXPIRED`).
- Failover is a signed operation sent to the chosen standby, accepted only after the old lease expires plus skew allowance, only for the named target, and only with a strictly higher epoch. Old controller then rejects mutations; placement CAS and monotonic reconciliation prevent rollback.
- Design is explicitly a fenced single-authority service, not a new consensus protocol.

Tests: **3/3 PASS** (12/12 together with capacity tests), covering a 1-vs-2 controller partition with concurrent conflicting direct ownership requests (exactly one grant, B/C rejected), stale epoch/ownership/version, bad signatures, replay idempotency, failover-before-expiry refusal, post-expiry fencing, lower-epoch/wrong-target refusal, and new-authority acceptance.

Deployment status: **not deployed**. `services/cloudflare-control-plane/worker.mjs` and deployed staging controllers were not changed or redeployed in this session; the module is local code/tests only. Live 1-vs-2 Cloudflare testing is still required before relying on this for production. Laptop is not a mandatory authority.

## 4. P0 — Quota optimization and forecasting (B70)

Implemented in `lib/chatmesh/infra/capacity.ts` with tests in `infra.test.ts`:

- Independent `databaseWindows` per node: CU size, active hours/day, role, monthly budget; total compute hours are summed per window rather than dividing or sharing one active window.
- Per-database utilization and exhaustion day; `proactiveMigrationDay` at 80% projected compute use.
- Test case: two always-active 0.25 CU databases consume 360 CU-h/month (not 105 shared), exhausting by day 16 with proactive migration day 13; optimizing one window to 8h/day gives 60 + 180 = 240 CU-h/month.

Not done in Phase 4C (remaining work): actual measured query reductions (message send 14, receipts 15, sync 3, session 4, outbox 10, backup checkpoints 127), receipt batching/transaction consolidation, success-path active-provider metrics. These are still open; forecasts are planning estimates, not observed provider bills.

## 5. P1 work not executed in Phase 4C

The following were not completed in the available execution window and remain open/unverified; no positive claim is made:

- Real Ably/Supabase/laptop WebSocket failover and low-quota tests; Ably 93% investigation; personal-channel multiplexing optimization (B72).
- Distinct-user 50/100/200/500 load stages with real writes/receipts/sync, attempted vs success including 429s, commits/sec, and 60-minute/multi-hour soak (B66, B67, B68). Prior shared-user 15 s benchmark is not sufficient.
- NOVA laptop production-like workload with RAM/CPU/temp/ZRAM/swap/disk/latency/queue monitoring and auto-stop (B69). NOVA was not touched.
- Deterministic versioned browser E2E harness, deck-exhausting matchmaking fixture fix, block/unmatch browser coverage, cross-tab leadership and realtime provider switching, physical Android (B71).
- Offsite/incremental encrypted backup restore without laptop, isolated storage targets (existing backup system unchanged).

## 6. Checks run

- `npx tsc --noEmit`: passed.
- `npx next build`: passed with routed app, inbox API, replication/failover and capacity changes.
- Local HTTP acceptance: 21/21 PASS.
- Unexpected-source outage/recovery drill: PASS with measurements above.
- Control-plane and capacity unit tests: 12/12 PASS.
- Full test suite, lint/format and targeted existing tests: rerun in final checkpoint command (see commit message/log).
- Migration rehearsal: local databases already migrated through `0018`; fresh migration rehearsal not repeated against production. Production untouched.

## 7. Bugs

B63–B72 entries with files, fixes, tests, measurements and deployment status are appended to `docs/chatmesh/complete-bug-audit.md`.

## 8. Production rollout

Still prohibited until explicitly authorized. Phase 4C changes exist only on `feat/chatmesh`; deployed control-plane worker and production services were not modified.
