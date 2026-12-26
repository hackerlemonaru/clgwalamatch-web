import { and, eq, lt } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { idempotencyKeys } from "@/lib/db/schema";

export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Executor = Database | Tx;

const WINDOW_MS = 24 * 60 * 60 * 1000;

export type ClaimResult =
  | { status: "claimed" }
  | { status: "duplicate"; response: unknown }
  | { status: "conflict" }
  | { status: "in_progress" };

/**
 * Atomic idempotency claim. Call inside the SAME transaction as the mutation.
 *
 * - First caller inserts a `pending` row and proceeds.
 * - Concurrent caller blocks on the primary key until the first commits or
 *   rolls back. If it commits, the second sees the stored result; a changed
 *   payload hash is a conflict; an unfinished row is "in progress".
 * - If the first rolls back, the second's insert succeeds and it does the work.
 *
 * The previous implementation claimed in its own autocommit statement, so a
 * crash left an orphan key and a retry got a fake success. That is gone.
 */
export async function claimIdempotencyKey(
  tx: Executor,
  input: {
    userId: string;
    key: string | null | undefined;
    scope: string;
    scopeId?: string | null;
    hash?: string | null;
  },
): Promise<ClaimResult> {
  if (!input.key) return { status: "claimed" };
  const key = input.key.slice(0, 128);
  const scopeId = input.scopeId ?? null;
  const hash = input.hash ?? null;

  const inserted = await tx
    .insert(idempotencyKeys)
    .values({
      userId: input.userId,
      key,
      scope: input.scope,
      scopeId,
      payloadHash: hash,
      status: "pending",
      updatedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ key: idempotencyKeys.key });

  if (inserted.length > 0) return { status: "claimed" };

  const [existing] = await tx
    .select()
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.userId, input.userId), eq(idempotencyKeys.key, key)))
    .limit(1);

  if (!existing) return { status: "in_progress" };
  if (existing.scope !== input.scope) return { status: "conflict" };
  if ((existing.scopeId ?? null) !== scopeId) return { status: "conflict" };
  if ((existing.payloadHash ?? null) !== hash) return { status: "conflict" };
  if (existing.status === "done")
    return { status: "duplicate", response: existing.response };
  return { status: "in_progress" };
}

/** Stores the exact canonical result before the mutation transaction commits. */
export async function completeIdempotencyKey(
  tx: Executor,
  input: { userId: string; key: string | null | undefined; response: unknown },
): Promise<void> {
  if (!input.key) return;
  await tx
    .update(idempotencyKeys)
    .set({ status: "done", response: input.response, updatedAt: new Date() })
    .where(
      and(
        eq(idempotencyKeys.userId, input.userId),
        eq(idempotencyKeys.key, input.key.slice(0, 128)),
      ),
    );
}

/** Removes a pending claim after a failed transaction (also rolled back anyway). */
export async function releaseIdempotencyKey(
  tx: Executor,
  input: { userId: string; key: string | null | undefined },
): Promise<void> {
  if (!input.key) return;
  await tx
    .delete(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.userId, input.userId),
        eq(idempotencyKeys.key, input.key.slice(0, 128)),
        eq(idempotencyKeys.status, "pending"),
      ),
    );
}

/** Bounded cleanup; run from the scheduled maintenance job, never per request. */
export async function pruneIdempotencyKeys(db: Executor): Promise<number> {
  const rows = await db
    .delete(idempotencyKeys)
    .where(lt(idempotencyKeys.createdAt, new Date(Date.now() - WINDOW_MS)))
    .returning({ key: idempotencyKeys.key });
  return rows.length;
}
