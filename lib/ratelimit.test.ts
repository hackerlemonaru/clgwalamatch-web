import { afterAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "";
const LOOPBACK = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(TEST_DB);
const hasDb = Boolean(TEST_DB && LOOPBACK);
if (hasDb) process.env.DATABASE_URL = TEST_DB;

import { getDb } from "@/lib/db";
import { rateLimitBuckets } from "@/lib/db/schema";
import { LIMITS, checkLimit, checkLimitMemory, resetLimits } from "@/lib/ratelimit";

const subjects: string[] = [];

describe("in-memory rate limiter fallback", () => {
  it("allows up to the bucket size then refuses", () => {
    resetLimits();
    const subject = `mem-${crypto.randomUUID()}`;
    const points = LIMITS.signup.points;
    for (let i = 0; i < points; i += 1) {
      expect(checkLimitMemory("signup", subject)).toBe(true);
    }
    expect(checkLimitMemory("signup", subject)).toBe(false);
  });

  it("isolates scopes and subjects", () => {
    resetLimits();
    const subject = `mem-${crypto.randomUUID()}`;
    expect(checkLimitMemory("signup", subject)).toBe(true);
    expect(checkLimitMemory("like", subject)).toBe(true);
    expect(checkLimitMemory("signup", `${subject}-other`)).toBe(true);
  });
});

describe.skipIf(!hasDb)("distributed rate limiter (local Postgres)", () => {
  afterAll(async () => {
    if (subjects.length > 0) {
      for (const subject of subjects) {
        await getDb()
          .delete(rateLimitBuckets)
          .where(eq(rateLimitBuckets.subject, subject));
      }
    }
  });

  it("enforces the shared bucket atomically and refills over time", async () => {
    const subject = `db-${crypto.randomUUID()}`;
    subjects.push(subject);

    // signup = 5/hour. Use three concurrent calls then check the persisted row.
    await getDb().delete(rateLimitBuckets).where(eq(rateLimitBuckets.subject, subject));

    const first = await Promise.all([
      checkLimit("signup", subject),
      checkLimit("signup", subject),
      checkLimit("signup", subject),
      checkLimit("signup", subject),
      checkLimit("signup", subject),
    ]);
    expect(first.filter(Boolean)).toHaveLength(5);
    expect(await checkLimit("signup", subject)).toBe(false);

    const [row] = await getDb()
      .select()
      .from(rateLimitBuckets)
      .where(eq(rateLimitBuckets.subject, subject));
    expect(row).toBeDefined();
    expect(row?.scope).toBe("signup");
    expect(Number(row?.tokens)).toBeLessThan(1);

    // Move updated_at back one full window: the bucket refills.
    await getDb()
      .update(rateLimitBuckets)
      .set({ updatedAt: sql`now() - interval '2 hours'` })
      .where(eq(rateLimitBuckets.subject, subject));
    expect(await checkLimit("signup", subject)).toBe(true);
  });

  it("keeps concurrent consumers from exceeding the limit", async () => {
    resetLimits();
    const subject = `db-conc-${crypto.randomUUID()}`;
    subjects.push(subject);
    // adminMutation = 20/min; 40 concurrent calls must allow at most 20.
    const results = await Promise.all(
      Array.from({ length: 40 }, () => checkLimit("adminMutation", subject)),
    );
    expect(results.filter(Boolean)).toHaveLength(LIMITS.adminMutation.points);
  });
});
