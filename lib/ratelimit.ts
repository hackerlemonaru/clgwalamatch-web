/**
 * In-memory token bucket. One process, one owner, ₹0.
 *
 * The interface is the point: swapping this for Upstash Redis later means
 * replacing `check` and nothing else. Keys are always server-derived
 * (userId or IP), never a client-supplied header.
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
  /** Chat poll endpoints: a 2.4s loop is ~1500/hour, so 2000 is a ceiling. */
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

/** True when the action may proceed. Costs one token. */
export function checkLimit(scope: keyof typeof LIMITS, subject: string): boolean {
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

/** Test seam only. */
export function resetLimits(): void {
  buckets.clear();
}
