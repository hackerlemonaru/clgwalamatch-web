# Distributed Database Architecture — DatabaseMesh

## 1. Principle

No conversation is served by two uncoordinated authoritative PostgreSQL
writers. Each partition has exactly one authoritative owner recorded in the
control plane. Quota does **not** move SQL writes arbitrarily: placement only
changes through an explicit, fenced ownership transfer.

## 2. Schema added in migration 0016

- `provider_nodes`: `verified_at`, `verified_by`, `replaces_node_id`,
  `quarantine_reason`. A node cannot enter `healthy` from `verifying` without a
  verification record (`VERIFICATION_REQUIRED`).
- `placements` (existing) extended with `ownership_epoch`, `fencing_token`,
  `last_validated_at`, `failover_eligible`.
- `writer_fences`: per-partition current authority and epoch.
- SQL functions:
  - `chatmesh_claim_writer_epoch(partition, expected_epoch, node_id, fencing_token)`
    — compare-and-swap authority claim; only one caller can advance an epoch.
  - `chatmesh_assert_writer_epoch(partition, epoch)` — called inside mutating
    chat transactions; raises if the caller's epoch is not the current
    authoritative epoch.
- `realtime_sessions`, `routing_snapshots`, `control_plane_leases`,
  `outbox_deliveries` support routing and control-plane leases.

## 3. Write path fencing

`lib/chatmesh/core/chat.ts` calls `assertWriterAuthority(tx)` in
`lockMembership`, which is used by every membership/conversation mutation
(append, edit, delete, receipts, block/unmatch, hide/delete). The current
partition (`CHATMESH_PARTITION`, default `default`) and epoch
(`CHATMESH_WRITER_EPOCH`, default 1) come from the application environment of
the authoritative deployment. After failover to a new epoch, a stale instance
keeps failing its write transactions until its epoch is updated or it is
removed; it cannot write conflicting rows.

Migration 0016 seeds the `default` fence at epoch 1. It is additive and applied
locally to `cwm_test` and `cwm`; it has **not** been applied to NOVA staging or
production.

## 4. Placement model (intended and partially implemented)

Each placement record is designed to hold: partition ID, current authoritative
node, placement version, ownership epoch, migration state, replication or
checkpoint position, last successful validation, failover eligibility.

Implemented now:

- schema fields and epoch fence functions;
- backup/restore tooling that preserves IDs, sequence numbers, deletion
  tombstones, revocations and metadata;
- stable message IDs (`client_id` unique per conversation+sender), contiguous
  per-conversation sequence locked in the same transaction, idempotency keys,
  monotonic read/delivered watermarks, deletion jobs.

Not implemented in this pass:

- a placement runner that creates/updates partition rows and performs an
  actual online ownership transfer;
- a logical-to-node router that sends partition SQL to different Neon/laptop
  databases;
- cross-shard joins, global uniqueness, and user-deletion fan-out across
  multiple partitions;
- automated failover. When authority for a partition is unsafe, writes fail
  closed (transaction error) and the canonical outbox preserves pending
  work rather than acknowledging undurable messages.

### Stable conversation-level placement design

Partition key: conversation (`matches.id`) hashed to a bounded bucket; all
writes for one conversation go to its authoritative node. Users are global
identities replicated to each partition that holds their conversations.
Cross-shard reads (inbox) use a derived local projection rebuilt from the
authoritative streams; it is not authoritative. Account deletion is a
coordinated operation that records tombstones and revocation in every
partition before confirming erasure.

### Standby modes

- Warm standby: Neon project/branch in the same region, restored from a verified
  daily dump plus WAL where available; validation runs restore drills only into
  loopback databases.
- Cold standby: encrypted daily dump in R2 plus an offsite copy (laptop + R2).
- Laptop offload: laptop Postgres is suitable for local staging partitions,
  outbox/background work, cache rebuilds and backup automation; it is not a
  mandatory dependency for cloud users to chat.

### RPO/RTO (from what is actually implemented and tested)

| Failure                          | RPO                                                                          | RTO                                           | Notes                                                      |
| -------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------- |
| Daily backup restore to fresh DB | ≤24 h (last daily)                                                           | restore drill time; local test/drill required | 15-min checkpoint manifest is **not** a recoverable backup |
| WAL/PITR                         | not implemented                                                              | —                                             | Neon PITR is plan-dependent; not verified on Free          |
| Laptop unavailable               | 0 for cloud users                                                            | immediate (outbox via after()/maintenance)    | session routing skips laptop when no serving session       |
| Neon project unavailable         | last verified backup (≤24 h) or async replica if configured (not configured) | manual restore + epoch bump                   | writes fail closed; no silent data loss claim              |
| Writer partition split           | 0 conflicting writes                                                         | until fence/authority reconciliation          | `chatmesh_assert_writer_epoch`                             |

No zero-data-loss claim is made. True incremental/WAL recovery is not
implemented in this repository.

## 5. Neon compute optimisation implemented

- The outbox worker no longer polls every 2 s forever: active cycles keep low
  latency, idle cycles back off exponentially to `OUTBOX_MAX_IDLE_MS` (30 s).
- Message/receipt routes dispatch through Next.js `after()` so the durable
  request path does not hold a worker loop.
- The worker is documented for the laptop DB or timer `--once`; running it
  continuously against Neon would keep compute awake.
- Rate limiter does one atomic SQL call per check and fails closed in
  production if the DB is unavailable instead of masking an outage.
- Health/readyz and telemetry routes avoid unbounded polling; telemetry rejects
  replay/old samples by sequence and timestamp.
- Pool settings remain bounded in `lib/db/pool-config.ts` (existing).

## 6. Migration and rollback

- Migration: `drizzle/0016_chatmesh_phase4.sql`.
- Local verification: applied to `cwm_test` and `cwm`; journal/hash recorded.
- Rollback considerations: the migration is additive (nullable columns, new
  tables, functions). Application rollback to Phase 3 code is safe while the
  extra nullable columns remain. Dropping the new tables/functions is only safe
  after all Phase 4 app instances are stopped. No destructive down-migration is
  auto-generated.
