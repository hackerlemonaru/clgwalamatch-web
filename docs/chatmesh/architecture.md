# ChatMesh architecture (Phase 0/1 baseline)

## 1. Dynamic provider registry

ChatMesh does not hardcode a primary or secondary provider. Every capacity source
is a row in `provider_nodes` (Postgres is the single registry authority):

| Column group | Fields                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| Identity     | `id`, `kind`, `name`, `endpoint`, `quota_scope`                                                                    |
| Roles        | `roles` (`gateway`, `controller`, `realtime`, `database`, `object-storage`, `queue`)                               |
| Capacity     | `capacity` (jsonb), `priority`, `max_connections`                                                                  |
| Health       | `state` (`new → verifying → healthy → draining → degraded → repairing → retired`), `last_healthy_at`, `last_error` |
| Quota        | `provider_quota_samples` (one row per dimension + measured_at), `budget_reservations`                              |
| Capabilities | `capabilities` (jsonb)                                                                                             |
| Workloads    | `assigned_workloads` (jsonb)                                                                                       |
| Availability | `availability_state` (`available`, `limited`, `unavailable`, `excluded`)                                           |
| Secrets      | `secret_ref` (environment variable name only; never a value)                                                       |
| Failover     | `failover_eligible`, `owner_approved`                                                                              |

Rules enforced in code (`lib/chatmesh/registry.ts`, `lib/chatmesh/quota/engine.ts`):

- New nodes start in `state = "new"`, `owner_approved = false`. They never
  receive work until an owner transitions `new → verifying → healthy` and sets
  `owner_approved = true`.
- Every state change uses optimistic CAS on `version` (`UPDATE ... WHERE id = $1 AND
version = $2`), records `updated_by` / `updated_reason`, and is rejected when
  the transition is not in the state machine. Two admins cannot apply conflicting
  changes.
- `listSafeNodes` / `listControllerSnapshot` never return `secret_ref` values.
  Snapshots can be signed (`signSnapshot`, HMAC-SHA256) so a replica can prove
  which registry version it is serving.
- Endpoints must be public https URLs (private/loopback addresses are rejected).
- Adding or replacing a node of an already-supported kind is an INSERT + state
  transitions, not a code change or frontend redeploy.
- Work admission (`canAdmitNewWork`) requires `state = "healthy"`,
  `owner_approved`, the requested role and a quota admission level that is not
  `decline`/`drain`/`stop`.

## 2. Control plane: three compatible endpoints, one authority

Three stateless controller replicas serve the same read API and the same signed
snapshot format:

1. Cloudflare account A (Worker + Durable Object, Phase 3)
2. Cloudflare account B (Worker + Durable Object, Phase 3)
3. Laptop controller (Node process, Phase 4)

**Single authority:** the routing state is the Postgres registry. Controllers
do not own state and do not accept routing mutations over the LAN/internet; they
hold a read-through cache of a signed snapshot and can only serve reads when
their cached snapshot signature and version are valid. Writes go through one
authenticated admin API that writes to Postgres with CAS. If the database is
unreachable, controllers fail **closed** for new routing decisions (serve last
signed snapshot only if it is within its TTL; otherwise 503). This prevents
split-brain: two controllers can never both believe they are authoritative,
because none of them is authoritative — the database row version is.

- Precedence for routing reads: same signed snapshot on all replicas. No
  "primary controller" flag exists in the schema.
- Stale config protection: snapshots carry `version`, `issued_at`,
  `expires_at` and an HMAC signature; a replica refuses a snapshot older than
  its TTL or with a bad signature.
- The control plane is never in the message hot path. Clients talk to the data
  plane (app API + realtime channel); per-message, typing and read-receipt
  events never call a controller. Controllers are consulted only for topology
  changes (seconds-to-minutes scale), not per event.

### Verified recovery of the control-plane registry and core DB

1. Identify the last known-good backup (R2 dump + WAL/PITR where available).
2. Restore into a **new** database instance (never overwrite the live one in
   place). Run `pnpm db:migrate` to confirm migrations match the app build.
3. Verify integrity: row counts of `messages`, `message_events`,
   `conversation_streams`, `conversation_inbox`; check `max(sequence)` equals
   `conversation_streams.last_sequence`; check every `provider_nodes.version`.
4. Promote by changing the connection secret (`DATABASE_URL`) through the
   provider, not by editing rows. Only one `DATABASE_URL` is active at a time;
   old instance is fenced read-only (`default_transaction_read_only = on`)
   before cutover.
5. Controllers pick up the new snapshot after the DB is promoted; old snapshot
   TTL expires. A controller that kept a stale snapshot past TTL returns 503
   until it refreshes.
6. Record the recovery in `outbox_events`/logs and re-run inbox rebuild
   (`rebuildInboxForMatch`) if any projection mismatch is detected.

Unauthorized promotion is prevented by: credentials only on the operator, no
write path from controllers, CAS on node rows, signed snapshots, and a single
active DB URL per environment.

## 3. Data authority and chat durability

Postgres is the canonical store for messages; the realtime provider is a
transport that can be replaced without changing history.

- Canonical IDs: server-assigned UUID plus per-conversation `sequence`
  (bigint, monotonic) and `revision` (optimistic edit/delete).
- Idempotency: `UNIQUE(match_id, sender, client_id)` partial index. A retry
  with the same `(clientId, payload)` returns the original ACK; a different
  payload with the same `clientId` is rejected with `CONFLICT`. Claim and
  insert happen in the **same** transaction as message + event + stream +
  inbox + outbox, so an acknowledged message is always a committed row.
- Ordered events: `message_events(conversation_id, sequence)` is the single
  ordered log (`message.created|edited|deleted|hidden|receipt.delivered|receipt.read|noop`).
  Replay from a cursor is bounded (`limit ≤ 200`); if the cursor falls behind
  `min_replay_sequence`, sync replies `reset` and the client reloads history.
- Outbox: `outbox_events` written in the same transaction for future realtime
  fan-out; a maintenance worker claims batches with `FOR UPDATE SKIP LOCKED`.
- Receipts: `conversation_inbox.last_read_sequence` and
  `last_delivered_sequence` are monotonic per user. An older/duplicate receipt
  never moves a watermark backwards. `messages.read_at` is still updated for
  the legacy poll endpoint.
- Edit/delete sync: edit bumps `revision` and appends an event; delete writes a
  tombstone (empty body, `media_key = null`) and queues the R2 object in
  `deletion_jobs`. Hide-for-me is per user (`message_hides`) and is projected as
  `noop` for the hider and `message.hidden` for the other member.
- Offline queue: client sends one request with a stable `clientId`; retry after
  reconnect is safe by idempotency. Phase 2 adds the bounded IndexedDB queue
  and realtime transport adapters.
- Client states: Pending (no ACK yet), Sent (ACK = durable commit), Delivered
  (partner's delivered watermark ≥ sequence), Seen (partner's read watermark ≥
  sequence).

## 4. Quota intelligence

`lib/chatmesh/quota/engine.ts` implements the policy; `provider_quota_samples`
stores measurements; `budget_reservations` holds admission reservations.

Dimensions tracked (one sample per node per dimension): database compute hours,
database storage GB, concurrent connections, monthly active users, realtime
messages, API invocations, CPU consumption, bandwidth, Durable Object
duration, Cloudflare requests/day, backup storage GB, backup operations.

Policy:

- Reserve 20% emergency headroom (`emergencyReserve`); usable remaining is
  `limit - used - reserved - reserve`.
- Fresh telemetry thresholds: warn ≥ 60%, decline new allocations ≥ 75%,
  drain/guard ≥ 85%, hard stop ≥ 95% or when the sample is stale (never
  "allow" on stale data).
- Exhaustion forecast (`forecastDays`): usable remaining divided by measured
  daily burn; a quiet period uses a conservative floor (0.5% of limit/day) so
  the date is never "infinite". `requiredMigrationHeadroomDays` tells the
  operator how many days remain before the date.
- The system starts preparing migration at "warn", stops adding new work at
  "decline", and drains at "drain" — it never waits for 100% exhaustion.
- Provider terms: no quota evasion, no multi-account rotation for free-tier
  limits; each node is a distinct approved resource and `owner_approved` is
  required.
