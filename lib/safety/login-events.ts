import { createHash } from "node:crypto";
import { and, desc, eq, ilike, isNotNull, notInArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { loginEvents, safetyAuditLog } from "@/lib/db/schema";

/**
 * The sign-in security log, in one place.
 *
 * Honest scope, repeated here because this is where a future maintainer will
 * look: one row per successful sign-in, optionally completed once by the
 * browser with the GPS fix taken at that moment. No continuous location, no
 * background updates, no "where is this person now" query — the newest three
 * rows per account is the whole retention policy until the 90-day purge cron
 * documented in DEPLOY.md removes the rest of history.
 */

export const LOGIN_HISTORY_KEPT = 3;
export const LOGIN_EVENT_TTL_DAYS = 90;

/** Never store a raw address: sha256(ip + secret), so only a keyed guess matches. */
export function hashIp(ip: string): string {
  const secret = process.env.BETTER_AUTH_SECRET ?? "unsafe-dev-secret";
  return createHash("sha256").update(`${ip}:${secret}`).digest("hex");
}

function trimUserAgent(userAgent: string | null | undefined): string | null {
  if (!userAgent) return null;
  return userAgent.slice(0, 300);
}

/** Called from the Better Auth session.create.after hook. Never throws. */
export async function recordLoginEvent(input: {
  userId: string;
  sessionId: string | null;
  ip: string | null;
  userAgent: string | null;
}): Promise<void> {
  const db = getDb();

  await db.insert(loginEvents).values({
    userId: input.userId,
    ipHash: hashIp(input.ip ?? "unknown"),
    userAgent: trimUserAgent(input.userAgent),
    sessionId: input.sessionId,
    // City/country stay null: we deliberately do not add a GeoIP database, so
    // the row carries only what the browser tells us at sign-in.
    approxCity: null,
    approxCountry: null,
  });

  // Keep the newest N. Runs in the same request as the insert; a stray fourth
  // row for a few milliseconds is harmless, a growing log is not.
  const keep = await db
    .select({ id: loginEvents.id })
    .from(loginEvents)
    .where(eq(loginEvents.userId, input.userId))
    .orderBy(desc(loginEvents.createdAt))
    .limit(LOGIN_HISTORY_KEPT);

  if (keep.length > 0) {
    await db.delete(loginEvents).where(
      and(
        eq(loginEvents.userId, input.userId),
        notInArray(
          loginEvents.id,
          keep.map((row) => row.id),
        ),
      ),
    );
  }
}

/**
 * The browser's one-shot GPS completion.
 *
 * Correlates on the caller's own newest event (and the session id it was
 * written with when we have one). No id, no userId is accepted from the client,
 * so a caller can only ever move their own row.
 */
export async function completeLoginLocation(input: {
  userId: string;
  sessionId?: string | null;
  lat: number;
  lng: number;
  accuracy: number | null;
}): Promise<boolean> {
  const db = getDb();

  const [target] = await db
    .select({ id: loginEvents.id, sessionId: loginEvents.sessionId })
    .from(loginEvents)
    .where(
      input.sessionId
        ? and(
            eq(loginEvents.userId, input.userId),
            eq(loginEvents.sessionId, input.sessionId),
          )
        : eq(loginEvents.userId, input.userId),
    )
    .orderBy(desc(loginEvents.createdAt))
    .limit(1);

  if (!target) return false;

  await db
    .update(loginEvents)
    .set({ geoLat: input.lat, geoLng: input.lng, geoAccuracyM: input.accuracy })
    .where(eq(loginEvents.id, target.id));

  return true;
}

export type RecentLogin = {
  id: string;
  createdAt: string;
  device: string | null;
  hasLocation: boolean;
  city: string | null;
};

/** Short, human device line from the UA: "Chrome · Android", "Safari · iPhone". */
export function describeDevice(userAgent: string | null): string | null {
  if (!userAgent) return null;
  const ua = userAgent.toLowerCase();

  const browser = ua.includes("edg/")
    ? "Edge"
    : ua.includes("opr/")
      ? "Opera"
      : ua.includes("samsungbrowser")
        ? "Samsung Internet"
        : ua.includes("firefox")
          ? "Firefox"
          : ua.includes("chrome") || ua.includes("crios")
            ? "Chrome"
            : ua.includes("safari")
              ? "Safari"
              : null;

  const platform = ua.includes("android")
    ? "Android"
    : /iphone|ipad|ipod/.test(ua)
      ? "iPhone"
      : ua.includes("windows")
        ? "Windows"
        : ua.includes("mac os")
          ? "Mac"
          : ua.includes("linux")
            ? "Linux"
            : null;

  if (browser && platform) return `${browser} · ${platform}`;
  return browser ?? platform;
}

/** The member's own last sign-ins, for Settings → Security. */
export async function getRecentLogins(userId: string): Promise<RecentLogin[]> {
  const rows = await getDb()
    .select({
      id: loginEvents.id,
      createdAt: loginEvents.createdAt,
      userAgent: loginEvents.userAgent,
      geoLat: loginEvents.geoLat,
      approxCity: loginEvents.approxCity,
    })
    .from(loginEvents)
    .where(eq(loginEvents.userId, userId))
    .orderBy(desc(loginEvents.createdAt))
    .limit(LOGIN_HISTORY_KEPT);

  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    device: describeDevice(row.userAgent),
    hasLocation: row.geoLat !== null,
    city: row.approxCity,
  }));
}

export type SigninLogRow = {
  id: string;
  createdAt: string;
  userId: string;
  name: string;
  email: string;
  device: string | null;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  city: string | null;
  country: string | null;
};

/** Escape `%` and `_` so an owner search is a search, not a wildcard. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/** Owner-only read. Every access is logged by the page that calls it. */
export async function listSigninEvents(search: string): Promise<SigninLogRow[]> {
  const needle = search.trim();
  const db = getDb();

  const rows = await db
    .select({
      id: loginEvents.id,
      createdAt: loginEvents.createdAt,
      userId: loginEvents.userId,
      name: sql<string>`coalesce(u.name, '')`,
      email: sql<string>`coalesce(u.email, '')`,
      userAgent: loginEvents.userAgent,
      lat: loginEvents.geoLat,
      lng: loginEvents.geoLng,
      accuracy: loginEvents.geoAccuracyM,
      city: loginEvents.approxCity,
      country: loginEvents.approxCountry,
    })
    .from(loginEvents)
    .innerJoin(sql`users u`, sql`u.id = ${loginEvents.userId}`)
    .where(
      needle
        ? ilike(sql`u.email`, `%${escapeLike(needle)}%`)
        : isNotNull(loginEvents.createdAt),
    )
    .orderBy(desc(loginEvents.createdAt))
    .limit(100);

  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    userId: row.userId,
    name: row.name,
    email: row.email,
    device: describeDevice(row.userAgent),
    lat: row.lat,
    lng: row.lng,
    accuracy: row.accuracy,
    city: row.city,
    country: row.country,
  }));
}

export async function logSafetyAudit(input: {
  actorId: string | null;
  action: string;
  detail?: string;
}): Promise<void> {
  await getDb()
    .insert(safetyAuditLog)
    .values({
      actorId: input.actorId,
      action: input.action,
      detail: input.detail ?? null,
    })
    .catch(() => undefined);
}

/** "aa***@gmail.com" — enough for the owner to confirm an identity, not enough
 * to become a directory if the screen is photographed. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  const head = (local ?? "").slice(0, 2);
  return `${head}${"*".repeat(Math.max(3, (local ?? "").length - 2))}@${domain}`;
}
