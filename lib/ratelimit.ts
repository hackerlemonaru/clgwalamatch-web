import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";

/**
 * Distributed token buckets backed by Postgres (`rate_limit_buckets`).
 *
 * One atomic upsert refills and consumes a token, so limits hold across every
 * serverless instance instead of only inside one process. If the database is
 * unreachable, a bounded in-process bucket keeps basic protection without
 * turning every request into a 500. Keys are always server-derived (userId or
 * IP), never a client-supplied header.
 */
type Bucket = { tokens: number; updatedAt: number };

const buckets = new Map<string, Bucket>();

export type Limit = { points: number; windowMs: number };

export const LIMITS = {
  signup: { points: 5, windowMs: 60 * 60 * 1000 },
  like: { points: 60, windowMs: 60 * 60 * 1000 },
  pass: { points: 300, windowMs: 60 * 60 * 1000 },
  message: { points: 120, windowMs: 60 * 60 * 1000 },
  report: { points: 20, windowMs: 60 * 60 * 1000 },
  upload: { points: 30, windowMs: 60 * 60 * 1000 },
  event: { points: 8, windowMs: 60 * 60 * 1000 },
  eventJoin: { points: 40, windowMs: 60 * 60 * 1000 },
  anon: { points: 20, windowMs: 60 * 60 * 1000 },
  samacharPost: { points: 5, windowMs: 24 * 60 * 60 * 1000 },
  samacharUpvote: { points: 200, windowMs: 60 * 60 * 1000 },
  samacharReact: { points: 300, windowMs: 60 * 60 * 1000 },
  samacharComment: { points: 30, windowMs: 60 * 60 * 1000 },
  media: { points: 1200, windowMs: 60 * 60 * 1000 },
  /** One GPS completion per sign-in; 20/hour is already generous. */
  loginBeacon: { points: 20, windowMs: 60 * 60 * 1000 },
  /** Chat poll/fallback endpoints: 2000/hour is a ceiling. */
  poll: { points: 2000, windowMs: 60 * 60 * 1000 },
  /** Call invites. A real person starts a handful an hour, never 40. */
  call: { points: 40, windowMs: 60 * 60 * 1000 },
  /** Admin console reads: 60/min. Mutations: 20/min. */
  adminRead: { points: 60, windowMs: 60 * 1000 },
  adminMutation: { points: 20, windowMs: 60 * 1000 },
} satisfies Record<string, Limit>;

function sweep(now: number): void {
  if (buckets.size < 5_000) return;
  for (const [key, bucket] of buckets) {
    if (now - bucket.updatedAt > 60 * 60 * 1000) buckets.delete(key);
  }
}

/** In-process fallback. Exported for tests and for the DB-error path. */
export function checkLimitMemory(scope: keyof typeof LIMITS, subject: string): boolean {
  const limit = LIMITS[scope];
  const key = `${scope}:${subject}`;
  const now = Date.now();
  sweep(now);

  const bucket = buckets.get(key) ?? {
    tokens: limit.points,
    updatedAt: now,
  };

  const refill = ((now - bucket.updatedAt) / limit.windowMs) * limit.points;
  bucket.tokens = Math.min(limit.points, bucket.tokens + refill);
  bucket.updatedAt = now;

  if (bucket.tokens < 1) {
    buckets.set(key, bucket);
    return false;
  }

  bucket.tokens -= 1;
  buckets.set(key, bucket);
  return true;
}

/**
 * Atomic across processes: on conflict, the available tokens are recomputed
 * from the stored row and elapsed time, one token is consumed if available,
 * and the stored value is clamped so an abusive burst cannot build unlimited
 * debt. A negative result means the request was refused.
 */
export async function checkLimit(
  scope: keyof typeof LIMITS,
  subject: string,
): Promise<boolean> {
  const limit = LIMITS[scope];
  try {
    const rows = await getDb().execute(sql`
      insert into rate_limit_buckets (scope, subject, tokens, updated_at)
      values (${scope}, ${subject}, ${limit.points} - 1, now())
      on conflict (scope, subject) do update set
        tokens = case
          when least(
            ${limit.points}::double precision,
            rate_limit_buckets.tokens
              + extract(epoch from (now() - rate_limit_buckets.updated_at))
                * 1000.0 / ${limit.windowMs}::double precision
                * ${limit.points}::double precision
          ) >= 1
          then least(
            ${limit.points}::double precision,
            rate_limit_buckets.tokens
              + extract(epoch from (now() - rate_limit_buckets.updated_at))
                * 1000.0 / ${limit.windowMs}::double precision
                * ${limit.points}::double precision
          ) - 1
          else greatest(
            ${-limit.points}::double precision,
            least(
              ${limit.points}::double precision,
              rate_limit_buckets.tokens
                + extract(epoch from (now() - rate_limit_buckets.updated_at))
                  * 1000.0 / ${limit.windowMs}::double precision
                  * ${limit.points}::double precision
            ) - 1
          )
        end,
        updated_at = now()
      returning tokens
    `);
    const row = Array.isArray(rows)
      ? (rows[0] as { tokens?: number } | undefined)
      : undefined;
    if (row && typeof row.tokens !== "undefined") {
      return Number(row.tokens) >= 0;
    }
    throw new Error("rate_limit_no_row");
  } catch {
    // DB down or table not migrated yet. Production fails closed by default
    // (a per-instance memory bucket is not a shared limit); local/dev keeps
    // the bounded memory fallback unless RATE_LIMIT_FAIL_CLOSED=1 is set.
    const failClosed =
      process.env.RATE_LIMIT_FAIL_CLOSED === "1" ||
      (process.env.NODE_ENV === "production" &&
        process.env.RATE_LIMIT_FAIL_CLOSED !== "0");
    if (failClosed) return false;
    return checkLimitMemory(scope, subject);
  }
}

/** Test seam only. */
export function resetLimits(): void {
  buckets.clear();
}
