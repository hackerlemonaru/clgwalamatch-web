# ChatMesh Phase 2 engineering report

Branch `feat/chatmesh` (based on Phase 1 commit `7636a48`). Production `main`,
the production database and the production deployment were not touched.
Migration `0014_chatmesh_phase2.sql` was applied only to the local `cwm` and
`cwm_test` databases. No secret value appears in this report or in the repo.

## 1. Summary of what shipped

- **Multi-provider realtime** with Ably (two free apps), Supabase Realtime
  Broadcast and the native WebSocket laptop gateway. No provider is static
  primary: every request selects eligible registry nodes by health, owner
  approval, quota admission, priority and headroom, and the browser fails over
  down that ordered list.
- **Server token minting**: opaque HMAC channel names (`chatmesh:conv:<hex32>`,
  `chatmesh:user:<hex32>`), content-free `{v:1, kind:"sync"|"call", ...}` hints,
  Ably TokenRequest issued per connect by `GET /api/chatmesh/realtime/token`
  (scoped to the caller's own channel + one conversation they belong to),
  HMAC-signed laptop WebSocket tokens.
- **Unified realtime client hook** (`useRealtimeHint`) for all three adapters
  with ordered failover; page reload re-syncs canonical history from Postgres.
- **IndexedDB cache + persistent offline queue** per account namespace, with
  bounded eviction, stored `clientId`s replayed in order, and cache clearing on
  sign-out.
- **Polling reduced**: thread sync fallback 5 s → 60 s while realtime is
  connected (visible/focused only, single-flight); call ringer poll 4 s → 30 s.
  Hints trigger immediate canonical `/api/chatmesh/sync`; missed hints are
  covered by the slow reconciliation poll.
- **Dynamic registry management**: admin API for provider list/register,
  state transitions (drain/quarantine/retire/disable), quota ingest and
  registry-driven replace; registry rows are authoritative once seeded, with
  env fallback only when the table is empty.
- **Quota guards**: collector script reads Ably dashboard stats (measured) and
  Supabase/Neon limits (estimate where the free plan has no usage API);
  admission levels (warn 60%, decline 75%, drain 85%, stop 95%/stale, 20%
  emergency reserve) exclude nodes from new realtime connections and hints.
- **Distributed rate limiting**: token buckets in Postgres
  (`rate_limit_buckets`) with one atomic upsert per check and an in-process
  fallback if the DB call fails. All 19 call sites await the async limiter.
- **DB pool optimization**: configurable pool (`poolSettings`), small default
  max 5, idle/lifetime/connect/statement/idle-in-transaction timeouts.
- **Encrypted backups + restore drill**: 15-minute checkpoint manifests (counts,
  checksums of 14 critical tables, stream watermarks) and daily full logical
  encrypted dumps (gzip + AES-256-GCM, `CWM1` envelope) to R2 private prefix or
  local dir; 7 daily + 4 weekly retention, 48 h checkpoint retention; pure-JS
  restore into a fresh loopback DB with count and deletion/revocation-record
  verification.
- **Compatibility harness**: browser feature probes run in headless Chrome for
  desktop and Android WebView user-agent profiles.

## 2. Credential verification (no values shown)

Verified live against the provider APIs before wiring:

| Provider       | Identity found                                                                                                     | Use in ChatMesh                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Neon           | org `org-morning-shadow-19365029` (free), project `clgwalamatch-dev` (`raspy-snow-14979054`, `aws-ap-southeast-1`) | Registered `neon-clgwalamatch-dev` (core/chat-store, healthy, priority 90). Existing `.env.local` prod `DATABASE_URL` left untouched.                                                 |
| Supabase       | project `clgwalamatch` ref `rcownrxpzykopkqksegw` (free, ACTIVE_HEALTHY, `ap-northeast-2`)                         | Registered `supabase-clgwalamatch-realtime` (realtime/chat-store, healthy, priority 100). Publishable/anon key on client, secret key server-side only.                                |
| Ably           | account `EkSxWA` app `1JUWTw`; account `1F4_Yw` app `yldTEA`                                                       | Registered `ably-clgwalamatch-1` (priority 110) and `ably-clgwalamatch-2` (priority 105), both healthy.                                                                               |
| Cloudflare R2  | existing working bucket `cwm-profile-media` (account `787bf77a…`) verified read/write/delete                       | Registered `r2-cwm-profile-media` (media/backup); backups go to prefix `backups/chatmesh`.                                                                                            |
| Cloudflare API | three legacy Global API keys (accounts `1a2030ca…`, `e21b0193…`, `ef220f36…`)                                      | Two `cloudflare-do` controller candidates registered but **not approved/active** (no Worker/DO deployed yet). Keys stored server-only; rotate to scoped tokens before production use. |
| Laptop         | no SSH/tunnel endpoint yet                                                                                         | `laptop-ws-gateway` registered as `new` / not approved. Gateway code and tests are complete.                                                                                          |

Secrets live only in the git-ignored `.env.local` (Phase 2 block) and are read
server-side through `process.env`; registry rows store only `secretRef` names.
`.env.example` lists variable names with empty values.

## 3. Changed files

Modified (tracked, 37 files, +905/−114 before this report):

- Realtime/bootstrap wiring: `app/api/chatmesh/{bootstrap,messages,messages/[id],receipts}/route.ts`,
  `app/(app)/chat/[matchId]/{page.tsx,thread.tsx}`, `app/(app)/layout.tsx`,
  `components/app/call-ringer.tsx`, `lib/calls/service.ts`,
  `app/(app)/settings/sign-out-button.tsx`, `app/api/cron/maintenance/route.ts`.
- Async rate limiter call sites (`await checkLimit(...)`): `lib/admin/access.ts`,
  `app/api/{anon/[id]/messages,avatar,banner,calls,calls/[id],calls/pending,chat/upload,colleges/ensure,events/banner,matches/[id]/messages,media/[...key],photos,safety/location-beacon}/route.ts`,
  `server/actions/{anon,discovery,events,samachar}.ts`.
- Core/config: `lib/ratelimit.ts`, `lib/db/{index.ts,schema.ts}`, `lib/chatmesh/core/{chat.ts,service.ts}`,
  `drizzle/meta/_journal.json`, `package.json`, `pnpm-lock.yaml`, `.env.example`.

New:

- Realtime: `lib/chatmesh/realtime/{client-types,channels,token,adapters,select,dispatch,client}.ts`,
  `lib/chatmesh/realtime/{token,realtime}.test.ts`,
  `app/api/chatmesh/realtime/token/route.ts`.
- Registry admin API: `app/api/admin/chatmesh/providers/route.ts`,
  `.../providers/[id]/{transition,quota,replace}/route.ts`.
- Client cache/queue: `lib/chatmesh/client/{store.ts,store.test.ts}`.
- Backups: `lib/chatmesh/backup/{crypto,retention}.ts`, `scripts/chatmesh/{backup-lib,backup,restore-test}.ts`.
- Laptop gateway: `services/laptop-gateway/{server.mjs,server.test.ts}`.
- Scripts: `scripts/chatmesh/{env,register-providers,collect-quota,verify-realtime}.ts`,
  `scripts/chatmesh/{browser-compat.html,compat-run.mjs}`.
- DB: `lib/db/{pool-config.ts,pool-config.test.ts}`, `lib/ratelimit.test.ts`,
  `drizzle/0014_chatmesh_phase2.sql`, `drizzle/meta/0014_snapshot.json`.
- Docs/evidence: `docs/chatmesh/{phase-2-report.md,compat-results.json}`.

Migration 0014 adds two additive tables: `backup_runs` and `rate_limit_buckets`.

## 4. Realtime design (as built)

- `lib/chatmesh/realtime/select.ts`: computes the ordered provider list for a
  user (and optional conversation membership check). Nodes must be owner
  approved, state `healthy`/`warning`, and quota admission not
  `decline`/`drain`/`stop`; sorted by priority, admission rank, headroom, name;
  10 s in-memory cache; DB failure degrades to polling.
- Server-side publishing (`dispatch.ts`): outbox rows become content-free sync
  hints sent to the conversation channel and recipient user channel through
  every active publisher (Ably REST, Supabase Broadcast REST, laptop gateway
  POST /publish). At-least-once; failures keep the outbox row pending with
  capped exponential backoff (5 s … 5 min). Call invites send a user-channel
  call hint best-effort after the request.
- Ably: server exchanges a per-channel publish-only TokenRequest
  (`clientId: chatmesh-server`) for a short-lived token and caches it.
  Ably accounts on MAU pricing reject the old `ably` v2 client (error 40168),
  so the browser uses `@ably/pubsub-device` 3.4.1, with a fresh TokenRequest
  minted on every connect/renewal by `/api/chatmesh/realtime/token` (fixes
  nonce replay 40105 on reconnect).
- Supabase: HMAC-named public Broadcast channels; client uses the anon JWT with
  `receive` only; server publishes with the secret key via REST broadcast.
- Laptop gateway: `services/laptop-gateway/server.mjs` (Node + `ws`) provides
  `/healthz`, `/ws` (auth with signed token, subscribes only channels named in
  the token, ping/pong) and `/publish` protected by `CHATMESH_LAPTOP_NODE_SECRET`.
- Database pool: defaults max 5, idle 240 s, lifetime 1800 s, connect 15 s,
  statement 15 s, idle-in-transaction 30 s; all overridable via env.

## 5. Testing and live verification performed

Local environment: Windows Git Bash, Node 24.19.0, pnpm 9.15.4, embedded
Postgres 19 on `127.0.0.1:55432` (`cwm`, `cwm_test`), no production access.

- `pnpm typecheck` → exit 0.
- `pnpm lint` → exit 0.
- `TEST_DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm_test pnpm test` →
  **20 files, 117 tests passed** (87 Phase 1 + 30 new). New suites cover:
  - `realtime.test.ts` (local PG): outbox hint fan-out to conversation +
    recipient channels with content-free payload, published marking; failure
    keeps row pending with backoff then retry succeeds; dynamic selection order
    [Ably, Supabase, laptop WS], quota 95% excludes Ably, draining Supabase
    removes it without frontend change, polling mode when none eligible.
  - `services/laptop-gateway/server.test.ts`: spawns the real gateway, token
    auth, channel scoping (forbidden channel not delivered), rejects bad
    tokens/publish secret.
  - `token.test.ts`: Ably TokenRequest MAC canonicalisation, malformed key;
    WS token roundtrip, expiry, tampered payload/signature; opaque channel
    derivation.
  - `ratelimit.test.ts`: memory fallback limits; Postgres bucket allows
    exactly 5 signup attempts and refills after window; 40 concurrent calls
    allow exactly 20 (`adminMutation`).
  - `pool-config.test.ts`: pool defaults/clamping; backup envelope roundtrip,
    wrong key/truncation/tamper rejection, key validation; retention 7 daily +
    4 weekly from 30 days = 11 kept; checkpoint pruning.
- Live provider roundtrip (`scripts/chatmesh/verify-realtime.ts`, real
  credentials): Ably app 1 ok (2933 ms incl. connect), Ably app 2 ok (1215 ms),
  Supabase ok (2577 ms), registry selection ok
  (`realtime: ably:52f4fb9e, ably:43fffedb, supabase:50388ac7`).
- Registry seed on local `cwm`: 8 nodes registered (5 approved healthy: neon,
  supabase, 2×ably, r2; laptop-gateway + 2 Cloudflare controllers left
  `new`/unapproved). Quota collector: 9 samples recorded — Ably measured from
  dashboard stats, Supabase/Neon estimate (`admission=allow`).
- Backups (local `cwm`, encrypted artifacts also verified on R2):
  - local target: daily ok (36 rows, 43 tables, 4039 bytes encrypted),
    checkpoint ok (14 critical checksums, 2491 bytes).
  - R2 target (`r2://cwm-profile-media/backups/chatmesh/...`): daily ok
    (39 rows, 43 tables, 4605 bytes encrypted), checkpoint ok (2491 bytes).
  - Restore drill from the latest R2 daily (`--from-r2` → fresh local
    `cwm_restore` with migrations applied): **ok, 39 rows across 43 tables,
    0 count mismatches**; preserved tables reported
    (`deletion_jobs=0, media_orphans=0, sessions=0, verifications=0,
admin_audit_log=18, safety_audit_log=0`) and a `restore_test` row written
    to `backup_runs`. A wrong/broken artifact fails closed.
- Browser compatibility (`node scripts/chatmesh/compat-run.mjs`, results in
  `docs/chatmesh/compat-results.json`): 25/25 probes pass for both profiles —
  desktop Chrome UA and Android 14 WebView UA (Chrome 159 headless, 390×844
  viewport). Probes include IndexedDB create/put/read/delete, localStorage,
  fetch, WebSocket echo, crypto.randomUUID/subtle AES-GCM/SHA-256,
  BroadcastChannel, structuredClone, Blob/object URLs, AbortController,
  RTCPeerConnection, MediaRecorder, ResizeObserver, IntersectionObserver,
  online/visibility, Intl.RelativeTimeFormat, modern builtins, and CSS
  dvh/aspect-ratio/sticky/:has/backdrop-filter/safe-area env().
  **Caveat:** the Android result is user-agent/viewport emulation in headless
  Chrome, not a run on a physical Android device or the compiled APK WebView.
- `DATABASE_URL=postgres://cwm@127.0.0.1:55432/cwm pnpm build` → exit 0.
- Smoke test of built app (`next start -p 3100`, local DB): `/` 200,
  `/api/healthz` 200, `/api/chatmesh/bootstrap` 401 unauthenticated,
  `/api/chatmesh/realtime/token` 401 unauthenticated,
  `/api/admin/chatmesh/providers` 404 unauthenticated (hidden by design
  without an admin allowlist). `/api/readyz` returned 503
  `db: "no_recent_traffic"` in passive mode before any DB activity — expected
  Phase 1 readiness semantics, not a failure.

## 6. Defects found and fixed during Phase 2

1. **Outbox claim crash (Phase 1 latent bug):** `claimOutboxBatch` compared
   `available_at` with a raw `sql` date parameter; drizzle/postgres-js passed a
   JS `Date` that postgres-js could not serialise (`ERR_INVALID_ARG_TYPE`), so
   any real outbox dispatch failed. Fixed by using the typed `lte()` operator.
   Covered by `realtime.test.ts`.
2. **Ably MAU pricing SDK incompatibility:** `ably` v2.30 was rejected with
   error 40168 (`@ably/pubsub-device 3.0.0+` required). Replaced with
   `@ably/pubsub-device@3.4.1`, removed `ably` dependency.
3. **Ably nonce replay on reconnect:** reusing one static TokenRequest in
   `authCallback` fails with 40105. Added `/api/chatmesh/realtime/token` so the
   browser fetches a fresh TokenRequest on every connect/renewal.
4. **Restore failure:** parameter typed as `jsonb` made postgres-js send the
   JSON text as a JSON string (`cannot call populate_composite on a scalar`).
   Fixed with `$1::text::jsonb`; restore drill now passes.
5. **Compat probe:** BroadcastChannel does not deliver a message to the same
   channel object that posts it; probe now uses sender and receiver objects.
6. Type fixes: strict `ProcessEnv` (`NODE_ENV` required) in helper signatures,
   Ably/Supabase SDK option typings, unused imports/vars, and stray route
   export.

## 7. Security notes

- No credentials committed; `.env.local` and `.secrets/` are git-ignored;
  `.env.example` has names only. R2 backups are encrypted (`CWM1` magic as
  authenticated AAD) and stored in a private bucket prefix.
- Channel names reveal no user/conversation ids; Ably tokens are per-user,
  per-channel, subscribe-only; Supabase clients get the anon key only; the
  laptop gateway ignores any channel not present in the signed token.
- Registry endpoints are admin-guarded; registration rejects non-HTTPS/WSS and
  private-network endpoints; nodes are never active until owner-approved.
- **Follow-up:** the three Cloudflare `cfk_` credentials are legacy Global API
  keys (broad access). They are stored server-only and unused by running code;
  rotate them to scoped Account API tokens before deploying controllers.

## 8. Request-count effect (computed from intervals, not load-tested)

- Chat thread safety sync: 1 request / 5 s → 1 request / 60 s while realtime is
  connected: **12× fewer** sync calls per visible conversation. Hint-driven
  syncs add one request per received hint (typically 1 per partner message or
  receipt), replacing many empty polls.
- Call ringer: 1 request / 4 s → 1 request / 30 s: **7.5× fewer** polls while
  realtime is connected.
- No real-traffic measurement was possible without a production deployment;
  verify with Vercel/local logs after approved rollout.

## 9. Remaining issues / blocked items

- **Laptop SSH/tunnel not provided:** gateway is implemented and tested but not
  reachable publicly. Once an endpoint exists, set `CHAT_LAPTOP_GATEWAY_URL`
  (and `CHAT_LAPTOP_WS_URL` if different), update the `laptop-ws-gateway` node
  via the admin API (`verifying` → `healthy`), and it joins assignment at
  priority 120.
- **Backup scheduling not automated:** scripts are ready
  (`pnpm chatmesh:backup --kind=checkpoint` every 15 min, `--kind=daily` daily;
  retention automatic). Vercel Hobby cron cannot run every 15 min, so use an OS
  scheduler on the laptop/VPS or an external cron once available. No paid plan
  was added.
- **No Vercel token provided:** no deployment, no environment changes, no
  production rollout. Production `main` and production DB untouched.
- Cloudflare Durable Object controllers are design/registry candidates only.
- Supabase free plan has no usage-history API (404) and Neon consumption
  history returned no periods, so those samples are `source: "estimate"` with
  used=0; Ably samples are measured. The stale/estimate rules keep admission
  pessimistic.
- `rateLimitBuckets` prune runs in the maintenance cron; until that cron runs on
  a schedule, old bucket rows accumulate slowly.
- Polling is reduced, not removed entirely: a 60 s/30 s safety reconciliation
  stays while realtime is verified, as planned.

## 10. Rollback

- Production was never modified; nothing to roll back there.
- On this branch: `git revert <phase-2-commit>` (or reset the branch) removes
  the code. Migration 0014 adds only `backup_runs` and `rate_limit_buckets`; it
  can be left harmlessly or dropped with `DROP TABLE backup_runs,
rate_limit_buckets;` after reverting.
- Disable realtime without a deploy: set the realtime nodes to `draining`
  (`POST /api/admin/chatmesh/providers/<id>/transition`) or leave the registry
  table empty; clients fall back to polling.
- Restore procedure: `pnpm chatmesh:restore-test --file=<artifact>` (or
  `--from-r2`) into a fresh loopback DB; for a real recovery, apply migrations
  and restore into the target database using the same `restoreParsedDump`
  flow.

## 11. Phase 3 / 4 plan

1. Laptop connectivity: tunnel endpoint, node activation, cron/systemd timers
   for 15-min checkpoints and daily backups on the laptop (₹0).
2. Alerting: healthchecks.io heartbeat and optional ntfy topic; alert on
   checkpoint age, admission levels, outbox backlog.
3. Cloudflare controller deployment with scoped API tokens (controller
   snapshot cache only, no split-brain).
4. Production rollout after approval: Vercel project env + token, apply
   migration 0014 to Neon, seed registry, canary realtime provider, watch
   quota/outbox/latency, then remove legacy polling path once soak passes.
5. Load/performance test of hint fan-out and sync endpoints, plus real Android
   device WebView run of the compat harness against the deployed URL.
