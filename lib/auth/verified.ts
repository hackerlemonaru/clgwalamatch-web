import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";

/**
 * Single source of truth for the 18+ gate.
 *
 * Deliberately a database read rather than a session field: Better Auth lets a
 * client-owned cookie carry the session payload, and an age decision must never
 * depend on what a cookie says, or on a field the adapter forgot to return.
 * One primary-key lookup, on every gate.
 */
export async function isAgeVerified(userId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ ageVerifiedAt: users.ageVerifiedAt, deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  return Boolean(row?.ageVerifiedAt) && !row?.deletedAt;
}
