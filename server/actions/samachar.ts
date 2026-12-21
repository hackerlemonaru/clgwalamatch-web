"use server";

import { and, count, eq, isNull, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { getSession } from "@/lib/auth/session";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { meshAppRoutingEnabled } from "@/lib/chatmesh/dbmesh/app-router";
import {
  samacharComments,
  samacharPosts,
  samacharReactions,
  samacharReports,
  samacharUpvotes,
  sessions,
  users,
} from "@/lib/db/schema";
import { isOwnerEmail } from "@/lib/env";
import { findBanned } from "@/lib/moderation/banned-words";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { getSamacharComments, getViewerFlair } from "@/lib/samachar/queries";
import {
  REACTIONS,
  REPORT_REASONS,
  SECTIONS,
  type Reaction,
  type SamacharCommentView,
  type SamacharPostView,
  type Section,
} from "@/lib/samachar/types";

const ABUSIVE_COPY = "abusive words not allowed — rephrase and post";

const composeSchema = z.object({
  section: z.enum(SECTIONS),
  heading: z.string().trim().min(3).max(50),
  body: z.string().trim().min(3).max(600),
});

/**
 * One enforcement point here, one in the composer. This is the backstop for a
 * modified or scripted client; ordinary taps never reach it with a bad word.
 * The word itself is never echoed back.
 */
export async function createSamacharPost(input: {
  section: Section;
  heading: string;
  body: string;
}): Promise<ActionResult<SamacharPostView>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!(await checkLimit("samacharPost", userId))) return fail("RATE_LIMITED");

  const parsed = composeSchema.safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const { section, heading, body } = parsed.data;
  if (findBanned(heading) || findBanned(body)) {
    return fail("VALIDATION_FAILED", ABUSIVE_COPY);
  }

  const flair = await getViewerFlair(userId);
  const [created] = await getDb()
    .insert(samacharPosts)
    .values({
      userId,
      collegeId: flair.collegeId,
      branchFlair: flair.branch,
      section,
      heading,
      body,
    })
    .returning({
      id: samacharPosts.id,
      createdAt: samacharPosts.createdAt,
      upvotes: samacharPosts.upvotes,
      branchFlair: samacharPosts.branchFlair,
    });

  if (!created) return fail("INTERNAL");

  logger.info("samachar_posted", { requestId, userId, postId: created.id });
  revalidatePath("/samachar");

  return ok({
    id: created.id,
    section,
    heading,
    body,
    branchFlair: created.branchFlair,
    upvotes: created.upvotes,
    reactionCount: 0,
    reactions: {},
    commentCount: 0,
    viewerUpvoted: false,
    viewerReaction: null,
    createdAt: created.createdAt.toISOString(),
  });
}

/** Toggle. The counter is maintained in the same transaction as the row. */
export async function toggleSamacharUpvote(input: {
  postId: string;
}): Promise<ActionResult<{ upvoted: boolean; upvotes: number }>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!(await checkLimit("samacharUpvote", userId))) return fail("RATE_LIMITED");

  const parsed = z.object({ postId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  const { postId } = parsed.data;

  type Update = { direction: 1 | -1; existing: boolean };

  const result = await getDb().transaction(async (tx): Promise<Update | null> => {
    const [post] = await tx
      .select({ id: samacharPosts.id })
      .from(samacharPosts)
      .where(and(eq(samacharPosts.id, postId), eq(samacharPosts.hidden, false)))
      .limit(1);
    if (!post) return null;

    const [existing] = await tx
      .select({ postId: samacharUpvotes.postId })
      .from(samacharUpvotes)
      .where(and(eq(samacharUpvotes.postId, postId), eq(samacharUpvotes.userId, userId)))
      .limit(1);

    if (existing) {
      await tx
        .delete(samacharUpvotes)
        .where(
          and(eq(samacharUpvotes.postId, postId), eq(samacharUpvotes.userId, userId)),
        );
      await tx
        .update(samacharPosts)
        .set({ upvotes: sql`greatest(${samacharPosts.upvotes} - 1, 0)` })
        .where(eq(samacharPosts.id, postId));
      return { direction: -1, existing: true };
    }

    /**
     * The counter must move only when a row was really inserted. Two concurrent
     * taps both read `existing = null`; the loser's insert no-ops, and an
     * unconditional +1 then left the counter permanently two ahead of the rows.
     * `.returning()` is the gate: no row, no increment.
     */
    const [inserted] = await tx
      .insert(samacharUpvotes)
      .values({ postId, userId })
      .onConflictDoNothing()
      .returning({ postId: samacharUpvotes.postId });

    if (!inserted) return { direction: 1, existing: true };

    await tx
      .update(samacharPosts)
      .set({ upvotes: sql`${samacharPosts.upvotes} + 1` })
      .where(eq(samacharPosts.id, postId));
    return { direction: 1, existing: false };
  });

  if (!result) return fail("NOT_FOUND");

  const [row] = await getDb()
    .select({ upvotes: samacharPosts.upvotes })
    .from(samacharPosts)
    .where(eq(samacharPosts.id, postId))
    .limit(1);

  // No revalidatePath: the counter is already on screen optimistically, and a
  // router refresh here is what made a second tap feel two seconds late.
  return ok({ upvoted: result.direction === 1, upvotes: row?.upvotes ?? 0 });
}

/** One reaction per student per post; tapping another emoji switches it. */
export async function reactToSamacharPost(input: {
  postId: string;
  emoji: Reaction;
}): Promise<ActionResult<{ emoji: Reaction }>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!(await checkLimit("samacharReact", userId))) return fail("RATE_LIMITED");

  const parsed = z
    .object({ postId: z.string().uuid(), emoji: z.enum(REACTIONS) })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const [post] = await getDb()
    .select({ id: samacharPosts.id })
    .from(samacharPosts)
    .where(and(eq(samacharPosts.id, parsed.data.postId), eq(samacharPosts.hidden, false)))
    .limit(1);
  if (!post) return fail("NOT_FOUND");

  await getDb()
    .insert(samacharReactions)
    .values({
      postId: parsed.data.postId,
      userId,
      emoji: parsed.data.emoji,
    })
    .onConflictDoUpdate({
      target: [samacharReactions.postId, samacharReactions.userId],
      set: { emoji: parsed.data.emoji },
    });

  return ok({ emoji: parsed.data.emoji });
}

/** Payload for the detail overlay; a direct query import would drag pg into the client bundle. */
export async function loadSamacharComments(input: {
  postId: string;
}): Promise<ActionResult<SamacharCommentView[]>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ postId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  /**
   * A hidden post must take its replies with it. Without this check the body
   * disappears from the wall while any student who kept the id still reads the
   * whole thread — moderation theatre for the body, an open door for comments.
   */
  const [post] = await getDb()
    .select({ id: samacharPosts.id })
    .from(samacharPosts)
    .where(
      and(
        eq(samacharPosts.id, parsed.data.postId),
        eq(samacharPosts.hidden, false),
        isNull(samacharPosts.deletedAt),
      ),
    )
    .limit(1);
  if (!post) return fail("NOT_FOUND");

  return ok(await getSamacharComments(parsed.data.postId));
}

/** Anonymous reply. Loaded lazily by the detail overlay, never with the wall. */
export async function addSamacharComment(input: {
  postId: string;
  body: string;
}): Promise<ActionResult<SamacharCommentView>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!(await checkLimit("samacharComment", userId))) return fail("RATE_LIMITED");

  const parsed = z
    .object({ postId: z.string().uuid(), body: z.string().trim().min(1).max(280) })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  if (findBanned(parsed.data.body)) {
    return fail("VALIDATION_FAILED", ABUSIVE_COPY);
  }

  const db = getDb();
  const [post] = await db
    .select({ id: samacharPosts.id })
    .from(samacharPosts)
    .where(
      and(
        eq(samacharPosts.id, parsed.data.postId),
        eq(samacharPosts.hidden, false),
        isNull(samacharPosts.deletedAt),
      ),
    )
    .limit(1);
  if (!post) return fail("NOT_FOUND");

  const [created] = await db
    .insert(samacharComments)
    .values({ postId: parsed.data.postId, userId, body: parsed.data.body })
    .returning({
      id: samacharComments.id,
      body: samacharComments.body,
      createdAt: samacharComments.createdAt,
    });

  if (!created) return fail("INTERNAL");

  logger.info("samachar_comment", {
    userId,
    postId: parsed.data.postId,
    commentId: created.id,
  });

  return ok({
    id: created.id,
    body: created.body,
    createdAt: created.createdAt.toISOString(),
  });
}

/** Three independent reports auto-hide a post until the owner reviews it. */
export async function reportSamacharPost(input: {
  postId: string;
  reason: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!(await checkLimit("report", userId))) return fail("RATE_LIMITED");

  const parsed = z
    .object({ postId: z.string().uuid(), reason: z.enum(REPORT_REASONS) })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const db = getDb();
  await db
    .insert(samacharReports)
    .values({
      postId: parsed.data.postId,
      reporterId: userId,
      reason: parsed.data.reason,
    })
    .onConflictDoNothing();

  const [row] = await db
    .select({ total: count() })
    .from(samacharReports)
    .where(eq(samacharReports.postId, parsed.data.postId));

  if (Number(row?.total ?? 0) >= 3) {
    await db
      .update(samacharPosts)
      .set({ hidden: true })
      .where(eq(samacharPosts.id, parsed.data.postId));
  }

  logger.info("samachar_reported", { userId, postId: parsed.data.postId });
  revalidatePath("/samachar");
  return ok(null);
}

async function requireOwner(): Promise<{ userId: string } | null> {
  const session = await getSession();
  if (!session?.user?.id) return null;
  if (!isOwnerEmail(session.user.email)) return null;
  return { userId: session.user.id };
}

export async function ownerSetPostHidden(input: {
  postId: string;
  hidden: boolean;
}): Promise<ActionResult<null>> {
  const owner = await requireOwner();
  if (!owner) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z
    .object({ postId: z.string().uuid(), hidden: z.boolean() })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  await getDb()
    .update(samacharPosts)
    .set({ hidden: parsed.data.hidden })
    .where(eq(samacharPosts.id, parsed.data.postId));

  logger.info("samachar_owner_hide", {
    ownerId: owner.userId,
    postId: parsed.data.postId,
    hidden: parsed.data.hidden,
  });
  revalidatePath("/samachar");
  revalidatePath("/settings/samachar-audit");
  return ok(null);
}

/** Ban = the existing DPDP soft-delete, plus their posts leave the wall. */
export async function ownerBanSamacharUser(input: {
  userId: string;
}): Promise<ActionResult<null>> {
  const owner = await requireOwner();
  if (!owner) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ userId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");
  if (parsed.data.userId === owner.userId) return fail("CONFLICT");

  await getDb().transaction(async (tx) => {
    await tx
      .update(samacharPosts)
      .set({ hidden: true })
      .where(eq(samacharPosts.userId, parsed.data.userId));
    await tx
      .update(users)
      .set({ deletedAt: new Date() })
      .where(eq(users.id, parsed.data.userId));
    // A banned account must not keep live sessions: soft-delete alone leaves
    // 30-day session rows behind that every gate has to bounce.
    await tx.delete(sessions).where(eq(sessions.userId, parsed.data.userId));
  });
  if (meshAppRoutingEnabled()) {
    const { enqueueSessionRevocation } = await import("@/lib/chatmesh/dbmesh/app-router");
    await enqueueSessionRevocation(parsed.data.userId).catch(() => 0);
  }

  logger.info("samachar_owner_ban", {
    ownerId: owner.userId,
    userId: parsed.data.userId,
  });
  revalidatePath("/samachar");
  revalidatePath("/settings/samachar-audit");
  return ok(null);
}
