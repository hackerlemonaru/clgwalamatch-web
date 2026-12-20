# Staging, migration and rollback procedure

## Isolated local staging

Never run dev/migration tests against the production `DATABASE_URL` in
`.env.local`. Local Phase 1 staging used an embedded PostgreSQL 19 cluster on
`127.0.0.1:55432` (separate data directory), with:

- `cwm` — local dev database (all migrations applied).
- `cwm_test` — integration tests (`TEST_DATABASE_URL`). Tests are skipped
  unless `TEST_DATABASE_URL` points at a loopback address.
- `cwm_legacy` — migration rehearsal: migrations 0000–0012 + legacy-shaped
  data, then 0013 applied to verify the backfill.

Commands:

```bash
# one-time local cluster (scratch binaries, not in repo)
pg_ctl -D C:/tmp/cwm-stage-pg/data -o "-p 55432 -c listen_addresses=127.0.0.1" start

# apply migrations to a chosen database (never omit DATABASE_URL override)
DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm      pnpm db:migrate
DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm_test pnpm db:migrate

# typecheck, lint, tests (unit + local-PG integration), build
pnpm typecheck && pnpm lint
TEST_DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm_test pnpm test
DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm pnpm build
```

`TEST_DATABASE_URL` is optional; without it the DB tests report skipped and only
unit tests run.

## Migration 0013 (`drizzle/0013_chatmesh_phase1.sql`)

Expand-only, non-destructive:

- New tables: `message_events`, `conversation_streams`, `conversation_inbox`,
  `outbox_events`, `deletion_jobs`, `attachment_intents`, `provider_nodes`,
  `provider_quota_samples`, `budget_reservations`.
- Added nullable/defaulted columns: `messages.client_id`, `messages.sequence`,
  `messages.revision` (default 1); `idempotency_keys.scope_id`/`payload_hash`/
  `status`/`response`/`updated_at`.
- New indexes (partial unique for client id and sequence, `anon_threads` one
  active pairing per person).
- Backfill: assigns per-conversation `sequence` ordered by `(created_at, id)`,
  creates stream cursors, created events (idempotent `ON CONFLICT`), inbox
  projections, converts `media_orphans` into pending `deletion_jobs`, and closes
  legacy duplicate active anon threads (newest kept).

Rehearsed on `cwm_legacy` with tie-timestamp messages, deleted media, an orphan
and duplicate active anon threads: sequences contiguous and deterministic,
events count = messages count, re-running the backfill does not duplicate
events, inbox preview/unread/read watermarks correct, duplicate anon thread
ended, orphan queued.

**Production order:** backup (`pg_dump -Fc` + R2 copy) → migrate staging →
migrate production → deploy app code → smoke `/api/healthz`,
`/api/readyz` (200), sign in, send message, see Delivered/Seen.

### Rollback

- App rollback: redeploy the previous Vercel build. The new endpoints are
  additive; old `/api/matches/[id]/messages` route still works.
- Database rollback: 0013 is expand-only. Preferred rollback is app rollback
  with 0013 left in place (old code ignores new tables/columns). If a full
  schema rollback is required: stop writes, restore the pre-migration dump into
  a new database, verify (row counts + `pnpm db:migrate` status), switch
  `DATABASE_URL`, and fence the old DB read-only. Do **not** run destructive
  `DROP`/`DELETE` against production in place.
- In-flight messages written after 0013 cannot be merged back into an old
  schema dump automatically; if a restore to pre-0013 is needed, copy the new
  `messages` rows for the affected window before cutover (they are still
  readable in the old columns).

## Production DB safety

- Treat the existing Neon database as production. No destructive operation
  was run against it.
- Use `pg_dump -Fc` before any migration; keep 14 daily copies in R2.
- Weekly restore drill into a scratch DB and local `pnpm dev` sign-in.
