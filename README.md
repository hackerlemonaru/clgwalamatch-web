# clgwalamatch

A tasteful, safe, **18+ matchmaking app for Indian college students**. Phone-first,
fast on a ₹8,000 Android over campus WiFi. Not a hookup app.

> The build contract is `COLLEGEWALAMATCH_AI_BUILD_BIBLE.md`; the long-form
> architecture reference is `COLLEGE​WALAMATCH_PROJECT_CONTEXT_AND_ARCHITECTURE.md`.
> Where they disagree, the bible wins. Part 1 (Foundation & Identity) is what
> exists today.

## Stack

Next.js 15 (App Router, Server Actions) · React 19 · TypeScript strict · Tailwind v4 ·
Drizzle ORM + Postgres · Better Auth · Vercel/Neon today, any $6 VPS tomorrow · ₹0/month.

## Run it (3 commands)

```bash
cp .env.example .env.local   # add BETTER_AUTH_SECRET (openssl rand -base64 32)
docker compose up -d db      # or point DATABASE_URL at any Postgres 15+
pnpm install && pnpm db:migrate && pnpm db:seed && pnpm dev
```

Open http://localhost:3000. Sign up with a date of birth 18+ years ago and pick a
college. Health check: http://localhost:3000/api/healthz.

Without Docker: create a database anywhere, set `DATABASE_URL`, then run the same
`pnpm db:migrate && pnpm db:seed && pnpm dev`.

## Checks (must stay green)

```bash
pnpm typecheck && pnpm lint && pnpm test && pnpm build
```

## Environment

| Variable                                                                                    | Required | Purpose                                                              |
| ------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------- |
| `APP_ORIGIN`                                                                                | yes      | Public origin. Drives auth callbacks, CSRF/action origin.            |
| `DATABASE_URL`                                                                              | yes      | Any Postgres 15+. The only thing that changes when you switch hosts. |
| `BETTER_AUTH_SECRET`                                                                        | yes      | Session signing. `openssl rand -base64 32`.                          |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`                                                 | no       | Enables "Continue with Google". Email+password works without it.     |
| `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET` / `R2_ENDPOINT` | no       | Photo uploads (Part 2).                                              |
| `LOG_LEVEL`                                                                                 | no       | `debug` \| `info` \| `warn` \| `error`. Default `info`.              |

## Architecture

```
app/            UI only (routes, layouts, forms)
  (auth)/       signin · signup
  (app)/        discover · matches · chat · settings   [18+ gate + tab bar]
  onboarding/   age gate for OAuth signups
  api/          auth handler · healthz
server/         server actions (the only write path)
lib/            db · auth · env · contracts · observability · matching (Part 2)
components/ui/  design-system primitives
```

Rules: `app/` → `server/` → `lib/`, never backwards. Every action returns
`{ ok: true, data } | { ok: false, code, message }`. Zod at every boundary. Age,
block and privacy checks are always server-side; the middleware is UX only.

### Data model (Part 1)

`colleges` · `users` (+ `sessions`/`accounts`/`verifications` for Better Auth) ·
`profiles` · `photos` · `likes` · `matches` (ordered pair, unique) · `messages` ·
`blocks` (composite PK) · `reports`.

Migrations are forward-only and live in `drizzle/`.

## Portability

Only three things ever change when infrastructure changes:

| Moving                                             | Change         |
| -------------------------------------------------- | -------------- |
| Postgres host (Neon ↔ Supabase ↔ droplet pg ↔ RDS) | `DATABASE_URL` |
| Media host                                         | `R2_*`         |
| Domain                                             | `APP_ORIGIN`   |

No code touches. `DEPLOY.md` has the VPS cutover and the backup drill.

## Screens

Screens are captured at 390×844. Part 1 ships the shell and auth; the screenshot
row lands with Part 2's discover deck.
