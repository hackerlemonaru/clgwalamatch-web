import { getDb } from "@/lib/db";
import { mediaOrphans } from "@/lib/db/schema";
import { logger } from "@/lib/observability/logger";

/**
 * Records a bucket object whose delete failed after a replace/remove.
 *
 * Never throws: the user's action has already succeeded and must not fail on
 * bookkeeping. The row makes the orphan visible in /admin/orphans.
 */
export async function recordOrphan(input: {
  key: string;
  userId?: string | null;
  reason: string;
}): Promise<void> {
  logger.warn("media_orphan", { key: input.key, userId: input.userId });
  try {
    await getDb()
      .insert(mediaOrphans)
      .values({
        objectKey: input.key,
        userId: input.userId ?? null,
        reason: input.reason,
      })
      .onConflictDoNothing({ target: mediaOrphans.objectKey });
  } catch (error) {
    // Logged above; the admin table may not exist yet on a staged deploy.
    logger.warn("media_orphan_record_failed", { error: String(error) });
  }
}
