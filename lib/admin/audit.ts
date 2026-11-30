import { createHash } from "node:crypto";
import { getDb } from "@/lib/db";
import { adminAuditLog } from "@/lib/db/schema";
import { logger } from "@/lib/observability/logger";

/**
 * Append-only admin trail.
 *
 * Every admin view and every admin action calls this. The IP is stored only as
 * sha256(ip + BETTER_AUTH_SECRET), matching the sign-in log, so the table can
 * corroborate a lawful request without becoming an address database.
 */
export type AdminAction =
  | "admin_view"
  | "user_view"
  | "chats_view"
  | "audit_view"
  | "aggregate_view"
  | "matches_view"
  | "set_status"
  | "set_suspect"
  | "de_match"
  | "create_matches"
  | "delete_message"
  | "edit_message"
  | "export_chats"
  | "export_aggregate"
  | "clean_orphan";

export function hashIp(ip: string): string {
  const secret = process.env.BETTER_AUTH_SECRET ?? "";
  return createHash("sha256").update(`${ip}:${secret}`).digest("hex");
}

export async function writeAdminAudit(input: {
  adminEmail: string;
  action: AdminAction;
  targetUserId?: string | null;
  details?: Record<string, unknown>;
  ip?: string | null;
}): Promise<void> {
  try {
    await getDb()
      .insert(adminAuditLog)
      .values({
        adminEmail: input.adminEmail,
        action: input.action,
        targetUserId: input.targetUserId ?? null,
        details: input.details ?? {},
        ipHash: input.ip ? hashIp(input.ip) : null,
      });
  } catch (error) {
    // Never fail the admin action on a log write, but never swallow silently.
    logger.error("admin_audit_write_failed", {
      action: input.action,
      error: String(error),
    });
  }
}
