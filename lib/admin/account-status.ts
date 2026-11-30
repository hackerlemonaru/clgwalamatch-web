import { eq, ne } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { logger } from "@/lib/observability/logger";

export type AccountState = "active" | "frozen" | "banned";

/**
 * Reads the moderation state on every gate.
 *
 * Deliberately tolerant of a database that has not had the admin migration
 * applied yet: a missing column must not lock every student out of the app.
 * The admin console itself still needs the migration; this gate does not.
 */
export async function accountState(userId: string): Promise<AccountState> {
  try {
    const [row] = await getDb()
      .select({ accountStatus: users.accountStatus })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const value = row?.accountStatus;
    return value === "frozen" || value === "banned" ? value : "active";
  } catch (error) {
    logger.warn("account_status_unavailable", { error: String(error) });
    return "active";
  }
}

export async function isAccountActive(userId: string): Promise<boolean> {
  return (await accountState(userId)) === "active";
}

/**
 * Ids hidden from discovery because an admin froze or banned them.
 *
 * Returns [] if the admin migration has not been applied yet, so the deck keeps
 * working during a staged deploy instead of failing for every student.
 */
export async function moderatedUserIds(): Promise<string[]> {
  try {
    const rows = await getDb()
      .select({ id: users.id })
      .from(users)
      .where(ne(users.accountStatus, "active"));
    return rows.map((row) => row.id);
  } catch (error) {
    logger.warn("moderated_ids_unavailable", { error: String(error) });
    return [];
  }
}
