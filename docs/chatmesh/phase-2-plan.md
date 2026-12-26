# Phase 2 implementation plan

Goal: replace polling with a shared realtime transport, add the bounded
IndexedDB cache/offline queue, and finish the deferred audit items — without
changing the ChatMesh contracts from Phase 1.

## 1. Realtime transport adapters (multi-provider)

- `lib/chatmesh/realtime/` interface: `publish(events)`, `subscribe(convId, fromSeq)`,
  `presence`, `close`. Implementations: mock (tests), Ably, Supabase Realtime,
  Cloudflare Durable Object WebSocket. Selected by `provider_nodes` roles, never
  hardcoded.
- Outbox worker drains `outbox_events` (`claimOutboxBatch` already exists) and
  publishes to the active realtime adapter; failures retry with backoff and
  never block the send transaction.
- Client subscribes to events; on every (re)connect it calls
  `/api/chatmesh/sync?after=lastSeq` so missed events are replayed from Postgres.
  The realtime provider is a fast path only; history always comes from the
  canonical log.
- Remove the 5 s visible-only sync poll once realtime is live (keep a slow
  safety reconciliation poll, e.g. 60 s, only while visible).

## 2. Bounded IndexedDB cache and offline queue

- Per-account database namespace (`chatmesh:<userId>`), account isolation on
  logout/switch.
- Bounded stores: last 50 messages per conversation + last 200 conversations,
  eviction by LRU with a size cap; schema versioning + migration; cache
  invalidation on `reset`/edit/delete/hide events.
- Offline queue: bounded (e.g. 50 pending ops), stable `clientId` per op,
  survives reload, replays in order on reconnect, deduplicated by server
  idempotency (`UNIQUE(match_id, sender, client_id)`), states Pending/Sent/
  Delivered/Seen.
- Sync protocol additions: page-based `events?after`, `pending` replay,
  conflict surfacing for edits.

## 3. Call screen and ringer

- Replace `lib/calls/service.ts` polling with realtime call events + push
  notification fallback; keep targeted expiry on the call row.

## 4. Control-plane adapters (CF-A, CF-B, laptop)

- Cloudflare Worker + Durable Object for controller snapshot cache (per account
  A and B), laptop Node controller; all read the same signed snapshot from
  Postgres. No split-brain: single DB authority, signed TTL snapshots, CAS
  admin.
- Admin endpoints (owner-authenticated) for node register/transition,
  quota sample ingest and routing snapshot; never called per message.
- Laptop gateway/queue worker node with heartbeat and drain behavior per
  `laptop-recovery.md`.

## 5. Quota collection + forecasting

- Collectors for each dimension in `quota.md` (provider APIs + internal
  meters), writing `provider_quota_samples`.
- Scheduled evaluator: computes `assessQuota` per node/dimension, sends alerts
  at warn/decline/drain, writes migration readiness summary (days to
  exhaustion + required headroom), and disables admission at decline.
- Budget reservations around expensive operations (backups, exports).

## 6. Remaining audit items

- DB-backed rate limiter (currently in-memory) — P1-16.
- Direct-to-R2 uploads for profile photos, banners and event banners (chat
  uploads completed in Phase 1).
- `upload` cleanup: remove legacy multipart path once old clients expire.
- Backup automation script + restore drill.
- Staged rollout/canary flags for realtime adapters.
- Load/performance test to verify request reduction and latency targets.

## 7. Keys needed for Phase 2 integration

- Neon: API key + org/project id (quota samples: compute hours, storage, MAU,
  connections; branches for staging).
- Supabase (if used as realtime or DB): project URL, anon key, service role
  key (secret).
- Ably: app key with publish/subscribe capabilities.
- Cloudflare account A and B: API tokens (Workers, D1/DO, account analytics)
  - account ids; R2 S3 credentials (if not already in Vercel env).
- Vercel: API token + project id (deployments, env management, cron).
- Laptop: reachable endpoint/tunnel hostname, SSH or agent install access,
  node secret; stored as `secret_ref` name only.
- Uptime/alarms: healthchecks.io ping key; ntfy topic (optional); R2 backup
  bucket credentials.
- Owner decisions: production spend cap per provider, backup cadence and
  retention, which realtime adapter is first.
