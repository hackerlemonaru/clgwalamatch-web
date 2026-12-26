# Production Rollout Checklist — Phase 4

Production `main`, production database records and production deployments are
**untouched**. Do not start production rollout until staging acceptance passes
and the owner explicitly authorizes it.

## 0. Preconditions (must be true before starting)

- [ ] Owner authorization for production rollout recorded.
- [ ] Staging acceptance reviewed; gaps listed in `phase-4-report.md` resolved
      or explicitly waived (Cloudflare control-plane deploy, Neon account 2
      project, Supabase JWT secret/RLS, NOVA staging migration/gateway deploy,
      browser E2E, Android WebView).
- [ ] `feat/chatmesh` green: typecheck, lint, build, tests.
- [ ] Secret scan clean: no credentials in tracked files/docs/logs.

## 1. Environment isolation

- [ ] Production `DATABASE_URL` still points to the intended production DB;
      staging/local `DATABASE_URL`s are separate. Verify before any command.
- [ ] Do not run `register-providers`, quota collector or outbox worker with a
      production-local `.env` pointing at the wrong database.
- [ ] `CHAT_REALTIME_TOKEN_SECRET`, `CHAT_CHANNEL_SECRET` and
      `BETTER_AUTH_SECRET` are distinct random values
      (`assertSeparatedSigningCredentials` enforces this in production).
- [ ] `CHAT_SUPABASE_JWT_SECRET` set if Supabase realtime is to be enabled;
      otherwise Supabase stays excluded (never public broadcast).
- [ ] Cloudflare domain token stored only in gitignored secrets/env; never in
      repo, logs or chat.

## 2. Database migration

- [ ] Take/verify a recent encrypted daily backup and a restore drill first.
- [ ] Apply `drizzle/0016_chatmesh_phase4.sql` to staging (NOVA) and verify
      `chatmesh_assert_writer_epoch`, `writer_fences` seed row epoch 1,
      `outbox_deliveries`, `realtime_sessions`, telemetry `sequence` unique
      index and backup columns.
- [ ] Apply to production during a maintenance window with `CHATMESH_PARTITION`
      and `CHATMESH_WRITER_EPOCH=1` configured on the authoritative app.
- [ ] Confirm migration is recorded in `drizzle.__drizzle_migrations`; do not
      blindly reapply (duplicate column errors).
- [ ] Rollback plan: additive migration; app rollback is safe with columns in
      place. Do not drop new tables until all Phase 4 instances are stopped.

## 3. Laptop gateway / NOVA rollout

- [ ] Deploy updated `services/laptop-gateway/server.mjs` and
      `nova-node-agent.mjs` to NOVA via existing SSH (no SSH/tunnel/password
      settings changed, no reboot).
- [ ] Gateway env includes `GATEWAY_AUDIENCE` matching the registered node's
      `config.audience`/name, `GATEWAY_VALIDATE_URL`, token/node secrets, and
      resource limits (`GATEWAY_MAX_*`, heartbeat/pong).
- [ ] `chatmesh-gateway` uses resource controls; verify all 5 ChatMesh services
      active with zero restarts; healthz 200 with expected audience.
- [ ] Confirm gateway can reach validate endpoint and rejects expired/revoked
      tokens; no PostgreSQL port exposed publicly.

## 4. Provider activation (zero extra cost)

- [ ] All 3 Neon projects/accounts verified; account 2 project created and
      verified, or documented as ready recovery config.
- [ ] Ably nodes healthy, quota samples recorded (unknown=null when API
      unavailable), thresholds configured for connections/channels/MAU/messages.
- [ ] Supabase RLS applied to each enabled project; private token URL works;
      public broadcast never used.
- [ ] Cloudflare Worker + Durable Object control plane deployed to A/B/C with
      per-account limits confirmed, authority protocol (fencing/leases) tested,
      and bounded config cache verified. (Not done in Phase 4 pass.)
- [ ] R2 backup target verified with encryption key held outside repository.

## 5. Realtime safeguards

- [ ] Single connection per tab verified in a real browser; two tabs elect a
      leader through BroadcastChannel; Android WebView falls back to one tab.
- [ ] No separate SDK connections for thread, inbox, ringer, receipts; hint
      handlers all multiplex via `useRealtimeHint`.
- [ ] Client status never `connected` after loss; expired tokens trigger
      refresh or stop, not infinite reconnect.
- [ ] Session leases reported to `/api/chatmesh/realtime/session`; dispatch
      only publishes through serving providers; partial-failure retry does not
      republish to succeeded providers.
- [ ] Ably dashboard shows channel count proportional to active sessions after
      rollout; alert thresholds at 60/70/75/80/90%.

## 6. Background jobs & backups

- [ ] Production does **not** run a continuous outbox worker against Neon;
      dispatch uses request `after()` + scheduled maintenance. Laptop worker
      points at laptop/local DB or `--once` timer.
- [ ] Daily backup cron runs encrypted dump to R2 + offsite/laptop copy;
      checkpoint cadence does not starve NOVA; disk/memory guards active.
- [ ] Restore drill passes with counts + checksums + preserved
      deletion/revocation records; record actual RPO/RTO.
- [ ] Release note states RPO = up to 24 h (daily) unless WAL/PITR is added;
      no zero-data-loss claim.

## 7. Verification after rollout

- [ ] API health and DB readiness 200; gateway health 200.
- [ ] Unauthorized publish 401; standard authenticated WebSocket connects,
      receives hints, and closes cleanly on logout.
- [ ] Short-lived token closes at expiry; revoked session closes on validate
      interval.
- [ ] Message send ACK only after commit; retry returns same canonical message;
      sync replays contiguous events; receipts monotonic.
- [ ] Blocked/unmatched user loses access; deleted account sessions and
      realtime leases revoked.
- [ ] Rate limiter fail-closed check in production (DB outage simulation in
      staging only).
- [ ] Monitor for 30–60 minutes: Ably channels/connections/MAU, Neon compute
      hours and autosuspend, gateway RSS/connections, outbox pending depth,
      error rates. Rollback if Ably channels exceed 70% or gateway memory
      approaches limit.

## 8. Rollback triggers

- Ably concurrent channels >75% or repeated 401/429 refusals.
- Message ACK mismatch, sequence gap, or false duplicate detection.
- Gateway connection leak / RSS growth beyond safe laptop memory.
- Database write errors after deployment that are not explained by a staged
  migration issue.
- Backup/restore verification failure.

Rollback steps: route traffic back to previous app deployment (schema is
additive), drain new providers, restore previous gateway binary, keep database
fence epoch consistent with the authoritative writer, verify backups before
any destructive change.

## Phase 4B addendum — additional gates before production

- [ ] Explicit owner authorization recorded; production `main`, production
      records/deployments remain untouched until then (true as of 2026-12-21).
- [ ] Resolve Phase 4B gaps: control-plane shared HMAC signing key/no quorum
      certificate; backup RPO daily ≤24 h (no verified WAL/PITR); physical
      Android/WebView test; Ably/Supabase live failover not tested; blocking/
      unmatching destructive browser retest.
- [ ] Heavy 500 DAU needs two Neon projects/accounts or reduced active window
      (106.1 CU-h/month > 100 free / 75 safe reserve on one project).
- [ ] Keep Neon `consumption_history` unavailable data as unknown (never 0);
      routing/quota collector degrade on unknown.
- [ ] Verify `getProfilePulse` ISO timestamp fix (`lib/social/queries.ts`) is in
      release; `/settings` works for users with matches (browser E2E evidence in
      `.secrets/browser-e2e-results.json`, 18/19 pass; local deck exhausted for one pass step).
- [ ] Run only local/staging load tests (`scripts/chatmesh/soak.ts`); do not
      exhaust Ably/Supabase/Neon; 429s are deliberate per-user/IP rate limits,
      reported separately from server failures.
- [ ] After deploy watch Neon endpoint state/active hours vs 75 CU-h reserve,
      autosuspend, CF A/B/C consistency, NOVA gateway RSS/connections, backup
      encryption/restore, outbox backlog; Phase 4 rollback triggers unchanged.
