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
- `/api/healthz` returns 503 when Postgres is unreachable, so a green check means
  the app can actually serve.

## 6. On-call (one human)

| Symptom            | First move                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------------- |
| healthz 503        | Check DB provider status page; confirm `DATABASE_URL` still resolves.                        |
| Signups failing    | `BETTER_AUTH_SECRET` set? `APP_ORIGIN` matches the real domain?                              |
| Site down, DB fine | `docker compose logs web` / Vercel deploy logs; roll back to last green.                     |
| Secret leaked      | Rotate first (`BETTER_AUTH_SECRET`, R2 keys), clean history second, tell users what changed. |

## 7. Release gate

`pnpm typecheck && pnpm lint && pnpm test && pnpm build` green, then:
migrate staging → deploy → smoke signup/signin/healthz → watch logs for 10 minutes.
Environments: `local`, `staging`, `production`. Never share secrets between them.
