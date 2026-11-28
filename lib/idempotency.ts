import { and, eq, lt } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { idempotencyKeys } from "@/lib/db/schema";

const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Records a client-supplied idempotency key for a user. Returns false when the
 * same key already ran inside the 24h window, which means "do nothing, reply
 * with the success shape". Missing keys are allowed: the unique constraints in
 * the database are the final guard against double rows.
 */
export async function claimIdempotencyKey(
  db: Database,
  input: { userId: string; key: string | null | undefined; scope: string },
): Promise<boolean> {
  if (!input.key) return true;
  const key = input.key.slice(0, 128);

  await db
    .delete(idempotencyKeys)
    .where(lt(idempotencyKeys.createdAt, new Date(Date.now() - WINDOW_MS)));

  const inserted = await db
    .insert(idempotencyKeys)
    .values({ userId: input.userId, key, scope: input.scope })
    .onConflictDoNothing()
    .returning({ key: idempotencyKeys.key });

  return inserted.length > 0;
}

/** Release a key so a retry after a failed write is not swallowed. */
export async function releaseIdempotencyKey(
  db: Database,
  input: { userId: string; key: string | null | undefined },
): Promise<void> {
  if (!input.key) return;
  await db
    .delete(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.userId, input.userId),
        eq(idempotencyKeys.key, input.key.slice(0, 128)),
      ),
    );
}
