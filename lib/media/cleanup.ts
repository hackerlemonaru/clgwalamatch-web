import { and, asc, eq, lte, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { attachmentIntents, deletionJobs, mediaOrphans } from "@/lib/db/schema";
import { logger } from "@/lib/observability/logger";
import { deleteObject, storageConfigured } from "@/lib/storage/r2";

const MAX_ATTEMPTS_BEFORE_ALERT = 5;

/**
 * Processes pending object-deletion jobs. Retries with exponential backoff;
 * a job only becomes `done` after R2 confirms the delete. Without storage
 * credentials the jobs stay pending instead of being silently marked done.
 */
export async function processDeletionJobs(
  limit = 25,
): Promise<{ processed: number; done: number; failed: number; skipped?: string }> {
  if (!storageConfigured()) {
    return { processed: 0, done: 0, failed: 0, skipped: "storage_not_configured" };
  }

  const db = getDb();
  const now = new Date();
  const jobs = await db
    .select()
    .from(deletionJobs)
    .where(and(eq(deletionJobs.status, "pending"), lte(deletionJobs.availableAt, now)))
    .orderBy(asc(deletionJobs.createdAt))
    .limit(limit);

  let done = 0;
  let failed = 0;

  for (const job of jobs) {
    try {
      await deleteObject(job.objectKey);
    } catch (error) {
      failed += 1;
      const attempts = job.attempts + 1;
      const backoffMs = Math.min(60 * 60 * 1000, 30_000 * 2 ** Math.min(attempts, 7));
      if (attempts === MAX_ATTEMPTS_BEFORE_ALERT) {
        logger.error("deletion_job_repeated_failure", {
          jobId: job.id,
          reason: job.reason,
        });
      }
      await db
        .update(deletionJobs)
        .set({
          status: "pending",
          attempts,
          availableAt: new Date(Date.now() + backoffMs),
          lastError: String(error).slice(0, 500),
        })
        .where(eq(deletionJobs.id, job.id));
      continue;
    }

    done += 1;
    await db
      .update(deletionJobs)
      .set({
        status: "done",
        completedAt: new Date(),
        attempts: job.attempts + 1,
        lastError: null,
      })
      .where(eq(deletionJobs.id, job.id));

    // Keep the legacy admin orphan list in sync: once the object is gone the
    // orphan row has served its purpose.
    await db.delete(mediaOrphans).where(eq(mediaOrphans.objectKey, job.objectKey));
  }

  return { processed: jobs.length, done, failed };
}

/** Marks expired upload intents so abandoned uploads are visible to cleanup. */
export async function expireAttachmentIntents(): Promise<number> {
  const rows = await getDb()
    .update(attachmentIntents)
    .set({ status: "expired" })
    .where(
      and(
        eq(attachmentIntents.status, "pending"),
        sql`${attachmentIntents.expiresAt} < now()`,
      ),
    )
    .returning({ id: attachmentIntents.id });
  return rows.length;
}

/** Count of pending deletion jobs; used by health and tests. */
export async function pendingDeletionCount(): Promise<number> {
  const [row] = await getDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(deletionJobs)
    .where(eq(deletionJobs.status, "pending"));
  return Number(row?.count ?? 0);
}
