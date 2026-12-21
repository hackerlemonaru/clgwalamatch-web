import { withDbFeature } from "@/lib/db/metrics";
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { logger } from "@/lib/observability/logger";

export type GateState =
  "ok" | "underage" | "frozen" | "banned" | "revoked" | "unavailable";

/**
 * Single source of truth for the account gate: 18+, not deleted, not frozen or
 * banned. One primary-key lookup returns all three fields, so a gated request
 * pays for one query instead of separate verification and moderation reads.
 *
 * Fail closed: a database error or a missing row returns `unavailable`.
 */
export async function accountGate(userId: string): Promise<GateState> {
  return withDbFeature("authentication", async () => {
    try {
      const [row] = await getDb()
        .select({
          ageVerifiedAt: users.ageVerifiedAt,
          deletedAt: users.deletedAt,
          accountStatus: users.accountStatus,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!row) return "unavailable";
      if (row.deletedAt) return "revoked";
      if (!row.ageVerifiedAt) return "underage";
      if (row.accountStatus === "frozen" || row.accountStatus === "banned") {
        return row.accountStatus;
      }
      if (row.accountStatus !== "active") return "unavailable";
      return "ok";
    } catch (error) {
      logger.warn("account_gate_unavailable", { error: String(error) });
      return "unavailable";
    }
  });
}

/** Backwards-compatible boolean check used outside the main gate. */
export async function isAgeVerified(userId: string): Promise<boolean> {
  return (await accountGate(userId)) === "ok";
}
