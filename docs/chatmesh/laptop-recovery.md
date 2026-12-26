# Laptop dependency and recovery

The laptop is one replaceable node among several. It is never the only copy of
anything and no chat write depends on it being online.

## What lives on the laptop

| Component                                              | Phase   | Canonical data?              | If it is lost                                                                                                                 |
| ------------------------------------------------------ | ------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Gateway (reverse proxy/queue worker)                   | Phase 4 | No                           | App API on Vercel + Postgres (Neon) continue; outbox/realtime fan-out is delayed until another replica or the gateway returns |
| Laptop database (staging/cache, optional read replica) | Phase 4 | **No** — never canonical     | No user data lost from the canonical store; cache is rebuilt from Postgres                                                    |
| Laptop storage (backup copy, media cache)              | Phase 4 | No — backups also copy to R2 | R2 canonical media + Neon/PITR backups remain                                                                                 |
| Controller replica                                     | Phase 4 | No — stateless               | CF-A / CF-B controllers serve the same signed snapshot                                                                        |

**Where users' messages are recovered from:** the canonical Postgres
`messages` + `message_events` + `conversation_streams` rows (Neon in
production, backed up to R2 by `DEPLOY.md` §4 and PITR). A returning client
replays events from its last cursor; if the cursor is older than
`min_replay_sequence` the client gets `reset` and reloads the bounded history
page from Postgres. No history depends on the laptop or on the realtime
provider.

**What happens to new messages:** sends go to the app API → single Postgres
transaction. If the laptop gateway is down, the API still commits the message,
event, outbox row and inbox projection. The message is acknowledged as Sent as
soon as the transaction commits (durable). Delivery/seen indicators advance
when the partner's client reconnects and posts receipts (via the API, not via
the laptop). Pending items are retried with the same `clientId`, so duplicates
are impossible.

## Scenarios

### 1. Laptop gateway failure

- Detection: heartbeat misses (2 consecutive probes), controller marks the
  laptop node `degraded` then `draining`; gateway role is no longer assigned.
- New work: API and realtime continue on other eligible nodes. Outbox events
  accumulate (durable) and fan-out resumes when any gateway replica is healthy.
- Recovery: when the laptop returns, it re-registers as `verifying`; a
  controller checks health and `owner_approved`; an operator moves it to
  `healthy`. Nothing is reconciled in message history because the gateway never
  owned history; only `outbox_events` status is replayed (idempotent per event
  id).

### 2. Laptop database failure

- The laptop DB is a cache/read replica at most. Losing it does not block the
  app: the single authority is Postgres (Neon).
- If the laptop DB was serving reads, those routes fail over to canonical
  Postgres; any stale cache is marked untrusted and rebuilt.
- Recovery: recreate the replica from a fresh base snapshot + WAL, verify
  replication lag is zero before marking healthy. It is never promoted as a
  write authority; promotion of a new write DB is only via the verified
  DB recovery procedure in `architecture.md` §2.

### 3. Laptop storage failure

- Canonical media objects live in R2. Backups are copied to R2 as well
  (`DEPLOY.md` §4). The laptop disk holds only a cache/extra copy.
- Loss means cache misses; media is re-fetched through the authorized media
  proxy from R2. Missing backup copy is re-created by the next scheduled dump.
- Pending `deletion_jobs` are processed by the maintenance worker regardless of
  the laptop; any objects that were only on the laptop are already gone, so the
  corresponding jobs are marked done/not-found.

### 4. Three-hour power outage

- Clients keep the local thread state and queue (Phase 2: bounded IndexedDB
  outbox with per-account isolation). On power loss the laptop drops; all
  traffic continues through Vercel + Neon + Cloudflare controllers.
- On return: the laptop boots, refreshes its signed registry snapshot (reject
  if expired), and does not serve traffic until health checks pass. Clients
  that had queued sends retry with the same `clientId`; the API deduplicates.
  Realtime backlog in `outbox_events` is drained in order per conversation.
- **No zero-data-loss claim:** messages that were only in the browser's
  in-memory state when the laptop lost power were never acknowledged and are
  shown as Pending (not Sent) until the retry commits. Durable acknowledged
  messages are in Postgres and are replayed from the event log.

### 5. Network or tunnel failure

- The laptop calls outbound; there is no inbound dependency on a home tunnel
  for core chat. If a tunnel is used for the laptop controller/gateway, a
  tunnel failure only removes that node. Cloudflare A/B remain.
- Reconnection uses backoff and the same signed snapshot check. A split network
  cannot create a second writer: writes still require Postgres credentials held
  only by the API.

### 6. Laptop permanently unavailable

- Remove (retire) the node row: `healthy/draining → retired`; it no longer
  appears in assignment or failover selection.
- New capacity: register a replacement instance of the same `kind` (new row,
  `new → verifying → healthy`) or use existing CF-A/CF-B nodes. No frontend or
  application redesign is required.
- Recovery of anything the laptop held: backups from R2, canonical Postgres and
  R2 media; rebuild caches from source. Restore drill: restore newest dump to a
  scratch DB, point local `pnpm dev` at it, sign in, open `/settings` and a
  thread.

## What is explicitly not claimed

- Asynchronous replication is **not** zero-data-loss. If an acknowledged write
  reached canonical Postgres, it survives laptop loss. Writes made only to the
  laptop cache or only in the browser while offline were not acknowledged and
  are recovered only by client retry (same `clientId`) or are lost if the
  client never retries.
- Promotion of a database is a manual, verified procedure with fencing; the
  system never auto-promotes a replica.
