import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { logger } from "@/lib/observability/logger";

/**
 * True when the account still has no gender and must pick one before the app
 * opens. Tolerant of a database that has not had the gender migration yet:
 * a missing column must never lock every student out.
 */
export async function needsGender(userId: string): Promise<boolean> {
  try {
    const [row] = await getDb()
      .select({ gender: users.gender })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return Boolean(row) && !row?.gender;
  } catch (error) {
    logger.warn("gender_gate_unavailable", { error: String(error) });
    return false;
  }
}
