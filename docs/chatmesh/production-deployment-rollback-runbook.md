# ChatMesh Production Deployment and Rollback Runbook

Date: 2026-12-21
Branch: `feat/chatmesh` (staging acceptance). **Production `main`, production data,
production deployments and production credentials were not changed. No
production cutover was performed or is authorized by this runbook.**

This is the operator procedure for a future, explicitly approved production
deployment. Every command must use an explicit `DATABASE_URL`; never rely on a
default `.env.local` target. No step in this runbook is destructive in place.

## 1. Database and account inventory

Record the values before any change in the change ticket. Do not print
credentials, connection strings or service keys in logs, tickets or chat.

| Scope                       | Identifier / location                                                                                        | Role                                                                                             | Production rule                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Production app DB           | Existing production Neon project/endpoint referenced by `.env.local` `DATABASE_URL`                          | Authoritative Google-auth user data, matches, messages, media metadata                           | Untouched until owner authorization; backup and read-only inventory first |
| Staging Neon A2             | `autumn-sky-09715974`, endpoint `ep-jolly-wind-bip53ioc`, org `org-sweet-shape-38461797`, 0.25 CU fixed      | Chat partition / ownership source in isolated staging                                            | Not production capacity                                                   |
| Staging Neon A3B            | `misty-night-26457364`, endpoint `ep-dawn-hill-biswjdz5`, org `org-royal-wildflower-93254553`, 0.25 CU fixed | Chat partition / ownership target in isolated staging                                            | Not production capacity                                                   |
| Isolated staging control DB | Local `postgres://cwm@127.0.0.1:56432/cwm_mesh_control`                                                      | Authoritative global identity, placements, epochs, fences, transfer state, node registry, quotas | Staging only; never point production at a laptop DB                       |
| NOVA recovery DB            | Isolated `cwm_mesh_recovery` reached through SSH tunnel `127.0.0.1:55433`                                    | Designated recovery target (`weight=0`, `placementEligible=false`)                               | Recovery/standby only; not a production writer                            |
| NOVA legacy staging DB      | `cwm` on the laptop, single-DB staging                                                                       | Staging compatibility / backup evidence                                                          | Not production capacity                                                   |
| Local test DB               | `postgres://cwm@127.0.0.1:56432/cwm_final_test`                                                              | Migrations and tests                                                                             | Never use for production                                                  |
| Production schema state     | `drizzle.__drizzle_migrations` ledger; tables from migrations 0013–0021                                      | Inventory read-only before backup                                                                | Record migration count/latest and table row counts                        |

Account and quota scopes (see `final-capacity-report.md` for limits):

- **Cloudflare**: A `chatmesh-control-plane-staging` account
  `1a2030ca3dfe1fd958c4fbf941b45192` is the single authoritative staging
  controller; same-account `chatmesh-control-plane-staging-b` shares that
  account's quota and is **not independent**. Independent controllers
  `chatmesh-control-b` (`e21b0193adf8fc1dec73409f7fd03f53`) and
  `chatmesh-control-c` (`ef220f36ca07dc20ac8f8ed072977d81`) are on separate
  accounts but run as observers with automatic promotion paused
  (`409 AUTHORITY_CHANGES_PAUSED_REQUIRES_FENCED_RECOVERY`). Observer accounts
  do not multiply active capacity.
- **Neon**: per-project 100 CU-hours/month, 1 GB storage, 5 GB public transfer,
  10 branches; account storage 20 GB shared. Fixed 0.25 CU endpoints suspend
  after ~5 minutes idle (measured 315 s in Phase 4C).
- **Ably**: two free apps, app1 `1JUWTw` (account `EkSxWA`) and app2 `yldTEA`
  (account `1F4_Yw`); 500 MAU, 500 concurrent connections, 500 concurrent
  channels, 6M realtime messages/month per app. Keep each app independent and
  balanced. Current staging Ably quota admission is stop (concurrent channel
  samples above 500 from synthetic probes); no live production traffic on them.
- **Supabase**: org-owned projects; per-project ~200 concurrent realtime
  connections, 2M messages/month and 500 MB DB; org-wide 5 GB egress, 1 GB
  storage and 2 active projects shared. `supabase-chatmesh-3` is private-only
  Broadcast; unknown quota is admission-stop, never zero.
- **R2**: 10 GB per account shared with media bucket; backup encryption key is
  held outside the repository.
- **LiveKit / Google OAuth**: existing production credentials and provider
  configuration are not changed by this branch; compatibility checks are
  mandatory before rollout.
- **NOVA laptop**: 3.3 GiB RAM staging/recovery host; not production capacity;
  optional outbox dispatch follows `/run/nova-memory/status.json`
  (`defer_optional_jobs` toggles on host I/O pressure, never disabled
  globally).

## 2. Pre-migration backup (must pass before any migration)

1. Confirm owner authorization and maintenance window in the change ticket.
2. Verify `DATABASE_URL` points at the intended production database; record
   only host/project identifier, never the password.
3. Take an encrypted logical backup with the fixed backup binary **before**
   applying migrations. Confirm artifact exists, non-zero size, and recorded
   SHA-256. Keep the encryption key outside the repository.
4. Restore the backup into a fresh scratch database and verify:
   - restore exit status and audit record preserved;
   - table count, per-table row counts and checksum manifest match the backup;
   - critical categories present: `users`, Google auth/session records,
     `matches`, `messages`, `message_events`, `conversation_inbox`,
     `outbox_events`, `attachment_intents`, `provider_nodes`,
     `database_placements`, `writer_fences`.
5. Record restore RTO and backup timestamp/RPO. RPO is at least up to the
   backup interval (daily ≤24 h unless WAL/PITR is added); **do not claim zero
   data loss**.
6. Copy the verified encrypted backup to the offsite/R2 location and re-check
   the SHA-256 there.

If backup creation, checksum, checksum manifest or restore verification fails,
stop: do not migrate.

## 3. Safe migration order

Migrations are additive/expand-only and ordered lexically by Drizzle. Apply and
verify in this order:

1. `0013_chatmesh_phase1.sql` — canonical events/inbox/outbox/streams,
   idempotency columns, backfill, deletion jobs.
2. `0014_chatmesh_phase2.sql` — placements/control-plane foundations.
3. `0015_chatmesh_phase3.sql` — mesh replication/checkpoint/fencing tables and
   triggers.
4. `0016_chatmesh_phase4.sql` — outbox deliveries, sessions, telemetry,
   backup columns, `writer_fences` seed epoch 1, `chatmesh_assert_writer_epoch`.
5. `0017_chatmesh_phase4b.sql` — hardening tables/functions.
6. `0018_chatmesh_phase4c.sql` — authority/lease/fencing fixes.
7. `0019_chatmesh_phase4c_fixes.sql` — final compatibility fixes.
8. `0020_chatmesh_final_hardening.sql` — recovery-target policy and
   authority-compatible staging control-plane tables.
9. `0021_chatmesh_outbox_coalescing.sql` — partial unique pending-dedupe index
   for outbox hints.

Safety rules:

- Rehearse the full chain on a fresh database and on a restored backup copy;
  verify `drizzle.__drizzle_migrations` count and latest row after each step.
- Apply to staging first, run acceptance checks, then apply to production only
  after explicit approval. Run with `CHATMESH_PARTITION` and
  `CHATMESH_WRITER_EPOCH=1` configured on the authoritative app so the seed
  fence matches the first writer.
- Never blindly reapply migrations; Drizzle records applied migrations. Check
  the ledger before retrying a failed statement.
- Do not drop or rewrite production tables, `users`, `matches`, `messages`,
  media metadata or Google auth/session records. If a migration fails, stop
  and use the rollback procedure in §6; do not hand-edit production rows.
- After migration verify: expected tables and indexes exist; unique pending
  `outbox_events` index exists; fence seed row epoch 1 exists; permission for
  `chatmesh_assert_writer_authority` works; `pg_stat_user_tables` row counts
  for existing tables are unchanged from inventory.

## 4. Staged rollout with feature flags

Flags default to safe/off and are enabled one stage at a time:

- `CHATMESH_APP_MESH=0` (or unset) — single-DB mode; required for first code
  deployment. Enable only after staging mesh acceptance and per-partition
  verification.
- Production outbox worker is not run continuously against Neon; dispatch uses
  request `after()` plus maintenance/`--once` scheduling to permit autosuspend.
- `CHATMESH_PARTITION` and `CHATMESH_WRITER_EPOCH` identify the writer; never
  start two writers with the same partition/epoch.
- Realtime providers are admitted only when healthy, owner-approved, verified
  and quota is not stop/unknown; provider registry/quota collection must run
  with non-production DBs until rollout stage 3.
- Control-plane authority changes remain paused; no automatic promotion without
  signed fenced recovery. Staging clock-skew tolerance is not a production
  setting; production default is `CHATMESH_AUTHORITY_CLOCK_SKEW_MS=2000`.
- Do not point production traffic at NOVA or a laptop database.

Stage order:

1. **Pre-flight**: backup verified (§2), migration rehearsal green, checks
   green, owner approval recorded. Confirm production `main` and data are
   untouched.
2. **Migrate** production schema during the window (§3) and re-run inventory
   counts/checksum sanity.
3. **App-only rollout**: deploy the new build on the previous infrastructure
   with `CHATMESH_APP_MESH=0`; old additive schema is compatible. Verify
   `/api/healthz` and `/api/readyz` (passive 0 DB queries; `?probe=1` active 2
   checks), Google sign-in/session, discover/match, inbox, send, sync,
   delivered/seen receipts, edit/delete, image upload/retrieval and media
   authorization.
4. **Provider controls**: enable quota collector/registry and minimal realtime
   token allocation; keep Ably channel usage sparse and balanced, preserve
   unknown=stop semantics, verify reconnect/token refresh/revocation and
   cross-tab leadership. Do not exceed provider free quotas.
5. **Mesh canary** (only after staged staging acceptance and explicit
   approval): register production nodes, set one partition/placement, verify
   writer fence, baseline/checkpoint on the designated recovery target,
   replication catch-up, ownership transfer with quota-trigger test, rollback
   safety, outbox coalescing and retention. Keep automatic failover paused
   unless fenced recovery is configured and tested.
6. **Steady state**: monitor for 30–60 minutes and then daily: DB readiness,
   auth errors/429s, message ACK/sequence/inbox integrity, replication lag and
   checkpoint lag, outbox pending depth, quota admission stops/unknowns,
   Neon active time/autosuspend, Ably channels/connections/MAU, Supabase
   connections/messages, R2 backup size/checksum, LiveKit token/room health,
   and controller authority/lease consistency.

## 5. Compatibility checks: Google auth, R2, LiveKit

- **Google auth**: keep production OAuth client IDs/secrets and callback URLs;
  set `APP_ORIGIN`/`BETTER_AUTH_URL` to the production origin; verify existing
  Google accounts can sign in without re-creation, sessions survive, and
  protected routes redirect when logged out. Never point production auth at a
  staging `DATABASE_URL`.
- **R2/media**: verify existing bucket name/key/endpoint/CORS and encryption
  config; signed/private retrieval must enforce conversation authorization;
  upload a test image in staging, retrieve it as a participant, and confirm a
  non-participant is denied. Rollback must not orphan or delete existing
  production media; deletion jobs remain durable.
- **LiveKit**: verify production URL/API key/secret and room-token issuance;
  join a real room with two participants, confirm media connects and tokens
  expire/revoke correctly. Keep calls UI controls and existing provider config;
  do not change production rooms or credentials during this rollout.
- **Backward compatibility**: additive schema lets old app code ignore new
  tables/columns; verify old routes still work before enabling new flags.

## 6. Rollback conditions and procedure

Trigger rollback (or pause the stage before continuing) for any of:

- Backup/checksum or restore verification failure; migration error or
  unexpected existing-data row-count change.
- Google sign-in/session failure; R2 image upload/retrieval/authorization
  failure; LiveKit token or real room failure.
- Message ACK mismatch, sequence gap, duplicate client ID, missing canonical
  event, inbox projection mismatch, receipt watermark regression.
- Writer fence/epoch violation, conflicting writes from two writers, stale
  authority accepted, split-brain or authority uncertainty, unintended
  ownership transfer, replication apply error that cannot be caught up.
- Outbox pending growth beyond recipient bound, publication to wrong provider,
  or provider quota >75% / repeated 401/403/429/5xx.
- Gateway leak/RSS growth, NOVA memory/I/O pressure, or unbounded browser
  reconnect/token-refresh loops.

Rollback procedure:

1. Stop the rollout stage: disable the newest feature flag (`CHATMESH_APP_MESH`
   first if mesh was enabled), drain new provider allocations, and pause
   ownership transfers/authority changes.
2. Redeploy the previous known-good application build. Because migrations are
   additive, leave `0013`–`0021` schema in place when possible so no data is
   dropped; old code ignores the added tables/columns.
3. For database-level failure before cutover: keep the production DB fenced,
   restore the verified pre-migration backup into a **new** database, verify
   row counts/checksums, then switch `DATABASE_URL` only after owner approval.
   Never run destructive `DROP`/`DELETE` in place.
4. For rollback after production writes: preserve authoritative data first.
   Stop writers, export/copy committed rows and events for the affected window,
   restore the verified backup to a new database, reconcile the canonical
   messages/events/receipts/inbox into it, verify fences/epochs/checksums, then
   switch with the next safe writer epoch. Old writers must be fenced; if
   exclusivity cannot be proven, keep writes paused rather than allowing
   conflicting writes.
5. Keep the previous DB and backup artifacts read-only until post-incident
   review; record exact RPO/RTO and any data loss window. Do not claim zero
   loss without proof.
6. Re-run staging acceptance and checks before any future production attempt.

## 7. Current production cutover decision

**NO-GO.** Production `main`, production data and production deployments remain
untouched. Staging acceptance is isolated and demonstrable, but free-tier
capacity (Neon 500-heavy compute/storage, Supabase 200-connection limit,
shared Cloudflare/R2 quotas), provider unknowns (Neon billing API 404, Supabase
project-3 quota unknown, Ably channel quota stop), NOVA recovery root-only
diagnostics and Linux/Android device gaps remain open gates. Close the open
items in `production-readiness-checklist.md` and obtain explicit owner
authorization before scheduling this runbook.

**Phase 7 update (2026-12-25, code `e8140a1`):** decision remains **NO-GO**.
The final restore and verification passed on the staging dataset after the
checksum-portability fix (14/14 tables on control and both nodes; original
restore artifact `ok=false` retained), RPO/RTO were measured (chat RPO 0 ms for
an idle window, quota telemetry 45 min, restore RTO 776 s), CI is green, and a
bounded observer regression plus SIGKILL persistence test passed. Open gates:
one owner-assisted POCO session (Google OAuth consent/callback, discovery,
messaging, Delivered/Seen receipts, real microphone/camera call under 5 min,
backgrounding/reconnect, logout/account-switch isolation), unknown cause of
the 137 soak failures, provider quota estimates/unknowns, verified maximum of
50 concurrent HTTP users, production-size restore, and explicit owner
approval. See `docs/chatmesh/phase7-final-report.md` §9, §10, §12 for the exact
one-session checklist and the prepared merge, migration, deployment,
monitoring and rollback sequence. No production or NOVA setting was changed.
