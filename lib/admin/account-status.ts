import { eq, ne } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { logger } from "@/lib/observability/logger";

export type AccountState = "active" | "frozen" | "banned" | "unavailable";

/**
 * Reads the moderation state on every gate.
 *
 * Fail closed: if the database cannot answer, the answer is `unavailable`,
 * never `active`. A moderation check that silently passes during an outage
 * lets a frozen or banned account keep writing. The old "missing column"
 * tolerance is gone because migration 0010 is part of the required schema
 * version; a schema mismatch is an outage condition, not a reason to open up.
 */
export async function accountState(userId: string): Promise<AccountState> {
  try {
    const [row] = await getDb()
      .select({ accountStatus: users.accountStatus })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row) return "unavailable";
    const value = row.accountStatus;
    if (value === "frozen" || value === "banned") return value;
    if (value === "active") return "active";
    return "unavailable";
  } catch (error) {
    logger.warn("account_status_unavailable", { error: String(error) });
    return "unavailable";
  }
}

export async function isAccountActive(userId: string): Promise<boolean> {
  return (await accountState(userId)) === "active";
}

/**
 * Ids hidden from discovery because an admin froze or banned them.
 * Fail closed: a database error propagates instead of returning `[]`, which
 * would put moderated profiles back into the deck.
 */
export async function moderatedUserIds(): Promise<string[]> {
  const rows = await getDb()
    .select({ id: users.id })
    .from(users)
    .where(ne(users.accountStatus, "active"));
  return rows.map((row) => row.id);
}
