# ChatMesh Phase 1 report

Branch `feat/chatmesh` (from `main` `e2fa60b`). No push, no production DB
operation, no production deployment.

## 1. Changed files

Modified (tracked, 31):

- `app/(app)/anon/[id]/anon-room.tsx`, `app/(app)/anon/anon-lobby.tsx` — visible-only single-flight polls (4 s), bounded message list.
- `app/(app)/chat/[matchId]/page.tsx` — removed `markRead` from render; 50-message bounded history + receipt state.
- `app/(app)/chat/[matchId]/thread.tsx` — sync loop (5 s, visible+focused, single-flight, immediate after send), stable `clientId`, receipts, direct-to-R2 upload, Pending/Sent/Delivered/Seen UI.
- `app/api/admin/actions/route.ts`, `app/api/admin/export/route.ts` — durable cleanup on admin actions; bounded export pagination + `X-Result-Truncated`.
- `app/api/anon/[id]/messages/route.ts` — `afterId` cursor support (sequence-ordered bounded reads).
- `app/api/chat/upload/route.ts` — intent → presigned PUT → complete/head validation, legacy multipart converted to completed intent.
- `app/api/cron/maintenance/route.ts` — deletion jobs, expired intents, outbox/idempotency prune, anon queue cleanup.
- `app/api/healthz/route.ts` — liveness only (no DB).
- `app/api/matches/[id]/messages/route.ts` — sequence-ordered reads, inbox-based partner watermark (legacy v1 compat).
- `app/api/media/[...key]/route.ts` — viewer authorization via `lib/media/access.ts`, no-store for restricted media.
- `components/app/tab-bar.tsx` — removed all-tabs prefetch on every navigation; prefetch on intent only.
- `drizzle/meta/_journal.json`, `drizzle/meta/0013_snapshot.json` — migration 0013 registered.
- `lib/admin/account-status.ts` — fail closed (`"unavailable"` on DB error).
- `lib/anon/queries.ts` — newest 300, keyset pagination, `hasMore`.
- `lib/auth/guard.ts`, `lib/auth/session.ts`, `lib/auth/verified.ts` — single-query `accountGate`, `requireVerifiedUserDetailed`.
- `lib/calls/service.ts` — removed global expire/sweep from polls; targeted expiry only.
- `lib/contracts/result.ts` — new result codes.
- `lib/db/index.ts`, `lib/db/schema.ts` — activity hook for readiness; new tables/columns/indexes.
- `lib/idempotency.ts` — claim inside the transaction, payload hash, complete/release, prune.
- `lib/social/queries.ts` — inbox projection reads, sequence-ordered bounded messages, avatar fix, bounded pulse, `partnerReadSequence`.
- `lib/storage/r2.ts` — `presignPut`, `headObject`; `deleteObject` throws when unconfigured.
- `server/actions/account.ts` — revocation first, deletion manifest, matches removed, anonymize.
- `server/actions/anon.ts` — single transaction pairing with advisory lock, queue insert inside tx, read-only status poll.
- `server/actions/chat.ts` — thin wrappers over ChatMesh service; `markConversationDelivered`; durable unmatch cleanup.
- `server/actions/discovery.ts` — transactional like/pass idempotency, conversation on new match, block queues media deletion.
- `.env.example`, `DEPLOY.md`, `drizzle/0013_chatmesh_phase1.sql`.

New:

- `lib/chatmesh/contracts.ts`, `lib/chatmesh/http.ts`, `lib/chatmesh/core/chat.ts`, `lib/chatmesh/core/service.ts`, `lib/chatmesh/quota/engine.ts`, `lib/chatmesh/registry.ts`.
- `lib/media/access.ts`, `lib/media/cleanup.ts`, `lib/db/health.ts`.
- `app/api/chatmesh/{messages,receipts,sync,bootstrap}/route.ts`, `app/api/chatmesh/messages/[id]/route.ts`, `app/api/chatmesh/conversations/[id]/history/route.ts`, `app/api/readyz/route.ts`.
- Tests: `lib/chatmesh/core/chat.test.ts`, `lib/chatmesh/quota/engine.test.ts`, `lib/chatmesh/contracts.test.ts`, `lib/chatmesh/registry.test.ts`, `lib/admin/account-status.test.ts`.
- Docs: `docs/chatmesh/{architecture,laptop-recovery,staging-and-rollback,phase-2-plan,phase-1-report}.md`.

## 2. Git diff summary

Tracked changes: 31 files, +2337 / −995 lines (`git diff --stat`), plus 32 new
files (untracked until commit). Commits on branch: `7928e5c chore: ignore local
.secrets directory` plus the Phase 1 commit.

## 3. Tests added and executed

Commands executed locally (Git Bash, Windows; isolated embedded Postgres 19 on
`127.0.0.1:55432`):

- `pnpm typecheck` → exit 0.
- `pnpm lint` → exit 0.
- `pnpm test` without `TEST_DATABASE_URL` → 14 files, 87 tests (DB tests skip; 6 DB tests skipped, remainder pass).
- `TEST_DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm_test pnpm test` → **14 files passed, 87 tests passed** (fresh `cwm_test` migrated 0000–0013).
- `DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm pnpm build` → exit 0.
- Migration rehearsal on `cwm_legacy` (0000–0012 + legacy-shaped seed + 0013) → passed (see §6).
- Started built app (`next start`, local DB, port 3100) and probed endpoints (see §9).

New tests cover: 100 concurrent duplicate sends (one canonical ACK, one row,
one event, one outbox row); same client id + changed payload conflict; 40
concurrent distinct sends with contiguous unique sequences; edit revision CAS,
delete tombstone + deletion job, single-use attachment keys; 205-event replay
across 3 pages, cursor reset on expiry and on shrink; bounded history; non-member
denial; hide-for-me masking of event payloads; delivered/read receipt
monotonicity, unread clearing, partner watermark, legacy `read_at`; inbox
projection rebuild; one-active-anon-thread DB constraint; media authorization
matrix (chat membership, deleted, blocked, reviewed/unreviewed photos, owner
preview vs deletion job); banner media; registry registration defaults, endpoint
validation, CAS transitions, quota sample assessment, snapshot signing; quota
engine reserves/thresholds/staleness/forecast; canonical JSON/payload hash and
media key parsing; fail-closed account gate with mocked DB errors.

## 4. Bugs fixed (audit register)

| ID    | Defect                                | Fix in Phase 1                                                                                                                                                                                                                                                                                                                                                |
| ----- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0-01 | False success on idempotency conflict | `UNIQUE(match_id, sender, client_id)` + payload hash; message/event/stream/inbox/outbox/claim in one transaction; duplicate returns exact original; conflict rejected; client keeps stable `clientId` per send and retries safely. Tested with 100 concurrent duplicates.                                                                                     |
| P0-02 | Media proxy unauthenticated           | Every media read goes through `canViewMedia`: chat requires match membership + not deleted + no block; photos/avatars reviewed + active owner + no block; banners/events by owner relation; owner preview blocked once key is queued for deletion; unknown keys denied. `Cache-Control: private, no-store`. Tested.                                           |
| P0-03 | Moderation fail-open                  | `accountState` returns `"unavailable"` on DB error; gate denies; `moderatedUserIds` throws (fail closed); session/guard use one `accountGate` query. Tested with failing DB.                                                                                                                                                                                  |
| P0-04 | Message event gaps                    | Server-allocated per-conversation `sequence` + contiguous `message_events` replay cursor with `limit`/`hasMore`/`reset`; deterministic migration ordering `(created_at, id)`; send ACK no longer advances sync cursor; single-flight sync. Tested beyond 200 events.                                                                                          |
| P0-05 | Mutation visibility                   | Versioned events for edited/deleted/hidden/receipt; client reducer applies events; stale revision rejected; tombstones durable. Tested.                                                                                                                                                                                                                       |
| P0-06 | Privacy cleanup                       | `deletion_jobs` queued in the same transaction for message delete, unmatch, block, account deletion, legacy orphans; maintenance worker retries idempotent R2 delete; `deleteObject` fails when R2 unconfigured instead of silently ignoring; matches no longer hard-deleted before references are queued. Tested job creation and media denial after delete. |
| P0-07 | Read authorization races              | Match row locked (`FOR UPDATE`) for send/edit/delete/receipt; membership/block/account rechecked inside the transaction; media auth rechecks membership/block/deletion on every request.                                                                                                                                                                      |
| P0-08 | Anonymous queue race                  | Pairing runs in one transaction with advisory lock; queue insert/removal inside it; partial unique indexes enforce one active pairing per person; status poll read-only; migration closes legacy duplicates. Tested DB constraint.                                                                                                                            |
| P0-09 | Account erasure migration             | Revocation first, sessions deleted, deletion manifest/outbox entries and jobs, matches removed and content anonymized; maintenance worker processes jobs; cookie claims still gated by account status on every request.                                                                                                                                       |
| P1-10 | Call poll tax                         | Pending poll no longer calls global `expireStale`/`sweepCalls`; targeted expiry on operations; cleanup only via scheduled maintenance.                                                                                                                                                                                                                        |
| P1-11 | Chat poll cost                        | New `/api/chatmesh/sync` uses one membership+conversation lookup and one indexed event query (no profile/mute/aggregate joins per poll); 5 s interval (was 2 s); visible+focused only; legacy route fixed to use bounded sequence query + inbox projection.                                                                                                   |
| P1-12 | Anon/call polling                     | Anon room 4 s, lobby 4 s, hidden-tab zero requests, single-flight; call polling deferred to Phase 2 realtime.                                                                                                                                                                                                                                                 |
| P1-13 | Unbounded chat list reads             | `getMatchesForUser` reads `conversation_inbox` projection (with rebuild helper); profile pulse bounded; anon list newest 300 with keyset; admin export bounded with truncation header.                                                                                                                                                                        |
| P1-14 | Read semantics                        | `markRead` removed from render; explicit receipt route (delivered/read) with monotonic watermarks, coalescing client-side; opening the page does not mark read; muted separate from receipts; `readAt` kept for old clients only.                                                                                                                             |
| P1-15 | Unbounded retries/UI state            | Single-flight sync/send; stable `clientId`; no retry on 4xx; pending state derived from queue; direct upload failures surface cleanly. IndexedDB durable queue is Phase 2.                                                                                                                                                                                    |
| P1-16 | In-memory limiter                     | **Remaining** (Phase 2: DB-backed token buckets). Polling reduction lowers pressure in the meantime.                                                                                                                                                                                                                                                          |
| P1-17 | DB client                             | Readiness activity hook added; pool tuning/transaction timeouts **remaining** (Phase 2).                                                                                                                                                                                                                                                                      |
| P1-18 | Health checks consume quota           | `/api/healthz` has no DB I/O; `/api/readyz` is passive (recent traffic marker), explicit `?probe=1` only for operators.                                                                                                                                                                                                                                       |
| P1-19 | Upload mismatch                       | Chat upload now intent → presigned PUT direct to R2 → complete (head check size/type) → message; 8 MiB no longer goes through the server action body; abandoned intents expire in maintenance; key single-use. Profile/banner direct upload **remaining** (Phase 2).                                                                                          |
| P1-20 | Backup/cleanup                        | Durable `deletion_jobs` + maintenance worker done; automated backup/restore drill script **remaining** (Phase 2, documented procedure in `staging-and-rollback.md`).                                                                                                                                                                                          |
| P2-21 | Browser/runtime memory                | Anon room caps list at 300, event-delivery bounded 200/page, cleanup of timers/listeners; full virtualization/IndexedDB bounded cache **remaining** (Phase 2).                                                                                                                                                                                                |
| P2-22 | Incidental traffic                    | Tab bar no longer prefetches all tabs on every navigation; prefetch on hover/press; `prefetch={false}`; no `revalidatePath` per send in new path.                                                                                                                                                                                                             |
| P2-23 | Test coverage                         | 5 new test files; 87 tests total passing including local-PG integration. Browser E2E remains Phase 2.                                                                                                                                                                                                                                                         |

Additional defects fixed in Phase 1 (the 8 extra findings):

1. Legacy duplicate active anonymous threads blocked the new constraints — migration closes duplicates deterministically.
2. `deleteObject` swallowed missing R2 configuration — now throws; worker skips when storage is not configured.
3. Unuploaded/arbitrary attachment keys could be reused as message media — intent must be complete and owned; key unique/single-use; orphan intents cleaned.
4. Anonymous status polling was writing to the DB — now read-only.
5. Profile pulse could scan up to 45 days of rows — bounded.
6. Admin export loaded the full table — paginated + `X-Result-Truncated`.
7. Anonymous message query/list unbounded — keyset + bound.
8. `healthz` issued a DB query per ping — split liveness/readiness.

## 5. Remaining issues

- In-memory rate limiter (P1-16); connection pool tuning/timeouts (P1-17).
- Realtime transport adapters (Ably/Supabase/DO WebSocket) and shared connection: thread/anon/call still use bounded polling in Phase 1 (5 s/4 s/3 s); control plane replicas and laptop gateway are design-only until Phase 3/4 credentials.
- Bounded IndexedDB cache + durable offline queue not yet implemented (Phase 2).
- Direct-to-R2 for profile photos/banners/event banners (chat only in Phase 1).
- Automated backup script and restore drill run (procedure documented).
- Control-plane admin API endpoints (node register/transition, quota ingest) — registry library and state machine are implemented and tested; HTTP admin surface is Phase 2.
- Quota collectors (provider APIs) are Phase 2; engine/registry/samples are implemented.

## 6. Database migration details

`drizzle/0013_chatmesh_phase1.sql` (expand-only):
new tables `message_events`, `conversation_streams`, `conversation_inbox`,
`outbox_events`, `deletion_jobs`, `attachment_intents`, `provider_nodes`,
`provider_quota_samples`, `budget_reservations`; nullable/defaulted columns on
`messages` (`client_id`, `sequence`, `revision`) and `idempotency_keys`;
partial unique indexes (`messages(match_id, sender, client_id)`,
`messages(match_id, sequence)`, one active anon thread per person, pending
deletion job per key).

Backfill (verified on `cwm_legacy` with tie timestamps, deleted media, orphan,
duplicate anon threads): per-match `sequence` via `row_number() over (partition
by match_id order by created_at, id)`; `conversation_streams` cursors; one
`message.created` event per legacy message (idempotent `ON CONFLICT`; re-run
gave 5 → 5); inbox rows with preview/unread/read watermark; `media_orphans` →
pending `deletion_jobs`; duplicate active anon threads ended (newest kept).
Rollback: see `staging-and-rollback.md`.

## 7. Security changes

- Account gate fail-closed with `"unavailable"`; moderation list throws on DB error.
- Media proxy authorized per object class on every request, `no-store`; deletion job overrides owner preview.
- Transactional permission checks with match row lock; no read-receipt or hide leak in event payloads (`message.hidden` carries no content; masked as `noop` for hider).
- Attachment intents enforce ownership, MIME/size, single use and expiry; direct R2 PUT via presigned URL only after auth.
- `secret_ref` only in registry; safe snapshots never include secret references; optional HMAC signing.
- Account deletion revokes first and queues durable cleanup; legacy orphan deletion is durable.
- Cron maintenance keeps bearer auth and returns counts only.

## 8. Request calculations (per active client)

| Flow                           | Before (main)                                                                                                                                                                          | After (Phase 1)                                                                                                                                                               | Reduction                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Chat thread open, visible 60 s | poll every 2 s = 30 GET/polls + render-time markRead and per-poll read updates; each poll ≈9 SQL ops (guard, conversation match + profile/block/mute/receipt, messages match + select) | sync every 5 s = 12 GET (single-flight, visible+focused) + 1 receipt POST only when watermark advances; ≈1 membership read + 1 indexed event read per poll; 0 requests hidden | −60% requests; ≈ −75% SQL steps per minute (from ~270 to ~72) and zero background DB work while hidden |
| Chat thread hidden 10 min      | 300 polls (old timer kept polling; focus only gated markRead)                                                                                                                          | 0                                                                                                                                                                             | −100%                                                                                                  |
| Send message                   | upload (8 MiB through server) + action + revalidate render; duplicate retry could return wrong row                                                                                     | 1 intent + 1 direct R2 PUT + 1 complete + 1 POST message (multipart legacy = 1 request); retries idempotent                                                                   | removes server body limit risk; one canonical commit per message                                       |
| Tab navigation                 | idle prefetch of all 5 tabs after every navigation = up to 5 extra server renders/DB reads per navigation                                                                              | 0 on navigation; 1 prefetch only on hover/press                                                                                                                               | −~5 route renders per navigation                                                                       |
| Anon room visible 60 s         | 25 polls (2.4 s)                                                                                                                                                                       | 15 polls (4 s); 0 hidden                                                                                                                                                      | −40% requests, −100% hidden                                                                            |
| Anon lobby visible 60 s        | 24 polls (2.5 s)                                                                                                                                                                       | 15 polls (4 s); 0 hidden                                                                                                                                                      | −37.5%, −100% hidden                                                                                   |
| Health pinger (5 min)          | 1 DB query per ping (~288/day, wakes DB)                                                                                                                                               | 0 DB queries                                                                                                                                                                  | −100% pinger DB queries                                                                                |
| Inbox load                     | scans all visible messages for all matches                                                                                                                                             | one indexed query on `conversation_inbox(user_id, last_activity_at)`                                                                                                          | bounded by page size                                                                                   |

These are code-derived counts; the concurrency and event-replay assertions are
measured by the integration tests. A live load test is Phase 2.

## 9. Actual measured performance (local, Windows, built app + local PG 19)

- Full test suite with DB: **87/87 passed in ~10.7 s** (includes 100 concurrent
  duplicate sends, 40 concurrent sends, 205-message replay, 100-event pages).
- Build: `pnpm build` exit 0; `/chat/[matchId]` route 15.9 kB (316 kB first load).
- Endpoint timings with `curl` (single sample, production build on `127.0.0.1:3100`):
  - `/api/healthz` 200, 9.9 ms
  - `/api/readyz?probe=1` 200 (`{"ok":true,"db":"up","latencyMs":64}`), 77.9 ms total
  - `/api/readyz` (passive, fresh process → `no_recent_traffic`) 503, 12.0 ms
  - `GET /api/chatmesh/sync` unauthenticated 401, 60.8 ms (first call, cold)
  - `GET /api/chatmesh/conversations/:id/history` unauthenticated 401, 15.8 ms
  - `POST /api/chatmesh/messages` unauthenticated 401, 10.9 ms
  - `GET /api/matches/:id/messages` (legacy) unauthenticated 401, 10.8 ms
  - `GET /api/media/photos/u1/none.jpg` unauthenticated 404 (fail closed)
  - `POST /api/cron/maintenance` without GET 405
- No production latency was measured; do not extrapolate these to Neon.

## 10. Rollback procedure

See `docs/chatmesh/staging-and-rollback.md`: redeploy previous build (0013 is
expand-only and old code ignores new tables); if schema rollback is mandatory,
restore the pre-migration dump into a new database, verify, switch
`DATABASE_URL`, fence the old DB read-only; never drop production objects in
place.

## 11. Phase 2 plan

See `docs/chatmesh/phase-2-plan.md`: realtime transport adapters + outbox
publisher, bounded IndexedDB cache/offline queue, call screen/ringer realtime,
CF-A/CF-B/laptop controller adapters and admin API, quota collectors/forecast
alerts, DB rate limiter, remaining direct uploads, backup automation, load test.

## 12. Keys needed (when available, stored as env/secret refs only)

- Neon API key + org/project id (quota samples, staging branch).
- Cloudflare account A and B: account ids + API tokens (Workers/Durable Objects/analytics), R2 keys if new bucket.
- Supabase (if chosen for realtime/DB): project URL, anon key, service role key.
- Ably: app key with publish/subscribe.
- Vercel: API token + project id.
- Laptop: reachable endpoint/tunnel hostname + SSH/agent install access + node secret name.
- Alerts: healthchecks.io ping key; ntfy topic (optional); backup bucket credentials.
- Decisions: per-provider spend cap, backup retention, first realtime adapter.
