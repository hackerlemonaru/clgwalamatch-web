# DEPLOY.md

Single-human runbook. Everything below assumes you are the only operator.

## Portability contract (verbatim, do not paraphrase)

**Switching Postgres hosts:** only `DATABASE_URL` changes (Neon↔Supabase↔Droplet pg ↔ RDS). Only `R2_*` changes for storage. Only APP_ORIGIN changes for domains. No code touch.

## 0. Local

```bash
cp .env.example .env.local        # BETTER_AUTH_SECRET=$(openssl rand -base64 32)
docker compose up -d db
pnpm install && pnpm db:migrate && pnpm db:seed && pnpm db:seed:demo && pnpm dev
curl -s localhost:3100/api/healthz   # {"ok":true,"checks":{"db":"up"}}
```

`pnpm db:seed:demo` is test-only: 4 demo profiles per metro plus matches, chats
and inbound likes. Remove all of it with `pnpm db:demo:clean` before real launch.

## 1. First deploy: Vercel + Neon

1. Neon: create a project in the closest region (`aws-ap-south-1` if available).
   Copy the pooled connection string into `DATABASE_URL`.
2. Vercel: import the repo, framework Next.js, root = repo root.
3. Env vars: `APP_ORIGIN=https://clgwalamatch.in`, `DATABASE_URL`,
   `BETTER_AUTH_SECRET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
   `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `PHOTO_AUTO_APPROVE=false`, optionally
   `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`.
4. Migrate + seed against Neon once, from your machine:
   ```bash
   DATABASE_URL='postgres://...neon.tech/cwm?sslmode=require' pnpm db:migrate
   DATABASE_URL='postgres://...neon.tech/cwm?sslmode=require' pnpm db:seed
   ```
5. Verify: `https://clgwalamatch.in/api/healthz` → 200 with `db: "up"`;
   sign up → age gate rejects a DOB under 18 → sign in → `/discover` loads.

## 1a. Media: Cloudflare R2

1. Bucket: `cwm-profile-media` (private; no public access, no bucket ACL).
2. Custom domain: `media.clgwalamatch.in` bound to the bucket in the R2
   dashboard (Cloudflare creates the CNAME in the zone).
3. Credentials: R2 → Manage API tokens → create an Object Read & Write token
   scoped to the bucket. The **Access Key ID is the token's ID** and the
   **Secret Access Key is the SHA-256 of the token value** — that pair goes in
   `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`. Never put the token itself in
   the app.
4. Endpoint: `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com` (or set
   `R2_ENDPOINT` to another S3 host; nothing else changes).
5. The bucket stays private. Images are served by `/api/media/<key>`, so no
   public ACL and no browser CORS rules are needed.
6. Moderation: keep `PHOTO_AUTO_APPROVE=true` until the review queue exists;
   set `false` before opening signups publicly, and only approved photos are
   eligible for discovery.

**Before real launch:** `pnpm db:demo:clean`, then delete the generated
portraits in `public/demo/` and their rows go with the demo profiles.

## 2. Vercel + Neon → DigitalOcean BLR droplet (≤15 min)

Target: 2027-01-01, $6/mo, Bengaluru.

1. `ssh root@<droplet>`; `apt update && apt install -y docker.io docker-compose-v2 git`.
2. `git clone <private repo> /opt/cwm && cd /opt/cwm`
3. `cp .env.example .env`; set `APP_ORIGIN`, `BETTER_AUTH_SECRET`. Keep Neon by
   setting `DATABASE_URL` to the Neon string — zero migration needed. To move the
   DB too, do step 3 of §3 first and point at the local Postgres service.
4. `docker compose up -d --build` (runs migrations + seed + `next start`).
5. Caddy for HTTPS:
   ```
   clgwalamatch.in {
     reverse_proxy 127.0.0.1:3000
   }
   ```
6. Cloudflare DNS: `A clgwalamatch.in -> <droplet ip>`, proxied. Verify
   `/api/healthz` returns 200 and a signup works.
7. Rollback: flip the DNS record back to Vercel. Window: under 10 minutes.

Keep Neon until the droplet has run clean for a week.

## 3. Leaving Neon

```bash
pg_dump -Fc "$NEON_URL" -f cwm-$(date +%F).dump
pg_restore -d "$NEW_URL" --no-owner --no-acl cwm-$(date +%F).dump
```

Then change `DATABASE_URL` only. Verify `/api/healthz`, sign in, open `/settings`.
Supabase Free pauses after a week idle and has no automatic backups — acceptable for
a secondary shard, not for the only copy of chat history.

## 4. Backups + restore rehearsal

Nightly (droplet cron or GitHub Action):

```bash
pg_dump -Fc "$DATABASE_URL" | gzip > cwm-$(date +%F).dump.gz
rclone copy cwm-$(date +%F).dump.gz r2:cwm-backups/   # rclone remote = same R2 creds
find . -name 'cwm-*.dump.gz' -mtime +14 -delete       # keep 14 days
```

**Weekly drill (10 minutes):** restore the newest dump into a scratch database,
point a local `pnpm dev` at it, sign in, open `/settings`. A backup you have not
restored is a hope, not a backup.

## 5. Uptime

- `healthchecks.io` pings `https://clgwalamatch.in/api/healthz` every 5 minutes.
- On failure it notifies you via `ntfy` (free, later self-hostable on your phone).
- `/api/healthz` is a process liveness probe: it never touches the database, so
  a DB blip cannot restart healthy instances or burn compute on probes.
- `/api/readyz` is passive by default: it reports ready only when this instance
  handled real database traffic in the last 10 minutes (no scheduled `SELECT 1`
  that keeps a scale-to-zero database awake). `/api/readyz?probe=1` is an
  operator-triggered bounded DB probe and returns 503 when Postgres is
  unreachable; use it for manual checks, never for the every-5-minute pinger.

## 6. On-call (one human)

| Symptom            | First move                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| readies/DB errors  | Check DB provider status page; confirm `DATABASE_URL` still resolves. Run `/api/readyz?probe=1`. |
| Signups failing    | `BETTER_AUTH_SECRET` set? `APP_ORIGIN` matches the real domain?                                  |
| Site down, DB fine | `docker compose logs web` / Vercel deploy logs; roll back to last green.                         |
| Secret leaked      | Rotate first (`BETTER_AUTH_SECRET`, R2 keys), clean history second, tell users what changed.     |

## 7. Release gate

`pnpm typecheck && pnpm lint && pnpm test && pnpm build` green, then:
migrate staging → deploy → smoke signup/signin/healthz → watch logs for 10 minutes.
Environments: `local`, `staging`, `production`. Never share secrets between them.

## 5. Sign-in security log (retention + purge)

`login_events` holds one row per successful sign-in: a keyed hash of the IP
(`sha256(ip + BETTER_AUTH_SECRET)`), the one GPS fix the browser may send right
after sign-in, the user-agent and the session id. Nothing else. The newest three
rows per person are kept by the sign-in hook itself.

The 90-day purge is scheduled, not a command somebody remembers to run.
`vercel.json` registers a cron at 03:15 UTC that calls
`/api/cron/maintenance`, which authorises with `Authorization: Bearer
$CRON_SECRET`, deletes `login_events` older than 90 days, hard-deletes accounts
soft-deleted more than 90 days ago, and sweeps calls older than any real call.
It answers with counts, never with rows. On the Hobby plan Vercel runs a cron at
most once a day, which is exactly the cadence this needs.

On a host that is not Vercel, the same job is one curl:

```bash
15 3 * * *  curl -fsS -H "Authorization: Bearer $CRON_SECRET" \
  https://www.clgwalamatch.in/api/cron/maintenance >> /var/log/cwm-retention.log 2>&1
```

`safety_audit_log` is owner-visible history and is deliberately **not** trimmed
by that job; rotate it manually after a year if it ever grows.

Notes that must keep being true:

- The raw IP is never stored. A lawful request gives an IP; hash it the same way
  (`sha256(ip + BETTER_AUTH_SECRET)`) to match rows.
- `/settings/safety-audit` is owner-email gated and writes a row to
  `safety_audit_log` on every view, before any data is read.
- `/settings/security` shows each member their own three sign-ins.
- Account deletion removes the rows immediately (server/actions/account.ts).

## 6. Consent and legal pages (DPDP)

- `/legal/privacy` — full notice, English + Hindi summary. `/legal/terms`,
  `/legal/guidelines`.
- Signup requires the checkbox, and the server refuses any `/sign-up/email` body
  without `consent=yes` (`lib/auth/server.ts`, `user.create.before`).
  `users.consent_at` is stamped server-side at that moment.
- Set the real grievance mailbox before public launch; the pages currently use
  `grievance@clgwalamatch.in` and `support@clgwalamatch.app`.
- `PHOTO_AUTO_APPROVE` must be `false` before public launch (M2 in the audit).

## 6a. Admin console

- Set `ADMIN_EMAILS` in Vercel Production (comma-separated). Unset means
  `/admin` returns 404 for everyone, including the owner.
- The session email must ALSO be verified. Sign in with Google for the
  allowlisted address; a password signup leaves `email_verified` false and is
  refused. This is deliberate: an allowlist keyed on an unverified address can
  be claimed by anyone who registers it first.
- Admin mutations are same-origin + JSON only, rate limited (60 reads/min,
  20 mutations/min), and every view/action writes `admin_audit_log` with the
  acting admin and `sha256(ip + BETTER_AUTH_SECRET)`. The retention job never
  purges that table; keep it for at least 365 days.
- `drizzle/0011_*.sql` adds `users.account_status`, `profiles.suspect`,
  `matches.source` and `admin_audit_log`. Take an owner-approved Neon
  backup/branch, then run `pnpm db:migrate` before using `/admin`.
- `/admin` sends `X-Robots-Tag: noindex` and `Cache-Control: no-store`, and
  `robots.txt` disallows it.

## 6b. College directory

`public/data/colleges.json` is the AISHE directory (69,974 institutions,
~1.34 MB gzipped), fetched lazily by the signup/onboarding typeahead. The page
no longer embeds the list. A picked college is materialized once by
`POST /api/colleges/ensure`, so `colleges` only holds institutions someone
selected. Regenerate with `node scripts/collect-colleges.mjs --input <dump>`;
the hand-picked first 120 ids are preserved. Attribution: THIRD_PARTY_DATA.md.

## 7. Android app

See `android/README.md`. In short: every push that touches `android/**` builds a
debug APK in the **Android** workflow and uploads it as an artifact. Product
changes do not need an APK — the shell loads the deployed web app, so a web
deploy is the live update channel.
