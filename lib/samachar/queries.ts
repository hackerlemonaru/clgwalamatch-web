import { and, desc, eq, gte, ilike, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import {
  profiles,
  samacharComments,
  samacharPosts,
  samacharReactions,
  samacharUpvotes,
  users,
} from "@/lib/db/schema";
import type { Reaction, SamacharCommentView, SamacharPostView, Section } from "./types";

const LIVE = () => and(eq(samacharPosts.hidden, false), isNull(samacharPosts.deletedAt));

export type FeaturedPost = {
  id: string;
  section: Section;
  heading: string;
  upvotes: number;
  reactionCount: number;
};

/**
 * The wall. Explicit column lists only: `user_id` is deliberately absent from
 * every normal read path, so no component can leak authorship even by accident.
 */
export async function getSamacharWall(userId: string): Promise<SamacharPostView[]> {
  const db = getDb();
  const posts = await db
    .select({
      id: samacharPosts.id,
      section: samacharPosts.section,
      heading: samacharPosts.heading,
      body: samacharPosts.body,
      branchFlair: samacharPosts.branchFlair,
      upvotes: samacharPosts.upvotes,
      createdAt: samacharPosts.createdAt,
    })
    .from(samacharPosts)
    .where(LIVE())
    .orderBy(desc(samacharPosts.createdAt))
    .limit(80);

  if (posts.length === 0) return [];

  const ids = posts.map((post) => post.id);

  const [countRows, voteRows, reactRows, commentRows] = await Promise.all([
    db
      .select({
        postId: samacharReactions.postId,
        emoji: samacharReactions.emoji,
        total: sql<number>`count(*)::int`,
      })
      .from(samacharReactions)
      .where(inArray(samacharReactions.postId, ids))
      .groupBy(samacharReactions.postId, samacharReactions.emoji),
    db
      .select({ postId: samacharUpvotes.postId })
      .from(samacharUpvotes)
      .where(
        and(inArray(samacharUpvotes.postId, ids), eq(samacharUpvotes.userId, userId)),
      ),
    db
      .select({ postId: samacharReactions.postId, emoji: samacharReactions.emoji })
      .from(samacharReactions)
      .where(
        and(inArray(samacharReactions.postId, ids), eq(samacharReactions.userId, userId)),
      ),
    db
      .select({
        postId: samacharComments.postId,
        total: sql<number>`count(*)::int`,
      })
      .from(samacharComments)
      .where(
        and(inArray(samacharComments.postId, ids), eq(samacharComments.hidden, false)),
      )
      .groupBy(samacharComments.postId),
  ]);

  const reactionsByPost = new Map<string, Record<string, number>>();
  for (const row of countRows) {
    const bucket = reactionsByPost.get(row.postId) ?? {};
    bucket[row.emoji] = Number(row.total);
    reactionsByPost.set(row.postId, bucket);
  }

  const voted = new Set(voteRows.map((row) => row.postId));
  const myReaction = new Map(reactRows.map((row) => [row.postId, row.emoji as Reaction]));
  const commentCounts = new Map(
    commentRows.map((row) => [row.postId, Number(row.total)]),
  );

  return posts.map((post) => {
    const reactions = reactionsByPost.get(post.id) ?? {};
    return {
      id: post.id,
      section: post.section as Section,
      heading: post.heading,
      body: post.body,
      branchFlair: post.branchFlair,
      upvotes: post.upvotes,
      reactionCount: Object.values(reactions).reduce((sum, value) => sum + value, 0),
      reactions,
      commentCount: commentCounts.get(post.id) ?? 0,
      viewerUpvoted: voted.has(post.id),
      viewerReaction: myReaction.get(post.id) ?? null,
      createdAt: post.createdAt.toISOString(),
    };
  });
}

/** Highest upvotes + reactions in the last 24 hours; null hides the block. */
export async function getMostTalked(): Promise<FeaturedPost | null> {
  const db = getDb();
  const [row] = await db
    .select({
      id: samacharPosts.id,
      section: samacharPosts.section,
      heading: samacharPosts.heading,
      upvotes: samacharPosts.upvotes,
      reactionCount: sql<number>`(select count(*)::int from samachar_reactions r where r.post_id = ${samacharPosts.id})`,
    })
    .from(samacharPosts)
    .where(and(LIVE(), gte(samacharPosts.createdAt, new Date(Date.now() - 86_400_000))))
    .orderBy(
      sql`${samacharPosts.upvotes} + (select count(*) from samachar_reactions r where r.post_id = ${samacharPosts.id}) desc`,
    )
    .limit(1);

  if (!row) return null;
  return {
    id: row.id,
    section: row.section as Section,
    heading: row.heading,
    upvotes: row.upvotes,
    reactionCount: Number(row.reactionCount),
  };
}

/** Everyone reads it in IST, whatever the server's clock is set to. */
export const SAMACHAR_TZ = "Asia/Kolkata";
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const LAUNCH_IST = Date.UTC(2026, 11, 1) - IST_OFFSET_MS;

/** Issue #1 on launch day; a simple IST day counter, no stored state. */
export function issueNumber(now = new Date()): number {
  const days = Math.floor((now.getTime() - LAUNCH_IST) / 86_400_000);
  return Math.max(1, days + 1);
}

export function issueDate(now = new Date()): string {
  return now.toLocaleDateString("en-IN", {
    timeZone: SAMACHAR_TZ,
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

/** Fetched only when a post is opened, so the wall stays one page-load cheap. */
export async function getSamacharComments(
  postId: string,
): Promise<SamacharCommentView[]> {
  const rows = await getDb()
    .select({
      id: samacharComments.id,
      body: samacharComments.body,
      createdAt: samacharComments.createdAt,
    })
    .from(samacharComments)
    .where(and(eq(samacharComments.postId, postId), eq(samacharComments.hidden, false)))
    .orderBy(samacharComments.createdAt)
    .limit(200);

  return rows.map((row) => ({
    id: row.id,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
  }));
}

/** Branch flair for the composer: CSE, ECE, … only when the profile has it. */
export async function getViewerFlair(userId: string): Promise<{
  collegeId: number | null;
  branch: string | null;
}> {
  const db = getDb();
  const [row] = await db
    .select({ collegeId: users.collegeId, branch: profiles.branch })
    .from(users)
    .leftJoin(profiles, eq(profiles.userId, users.id))
    .where(eq(users.id, userId))
    .limit(1);
  const branch = row?.branch?.trim();
  return {
    collegeId: row?.collegeId ?? null,
    branch: branch ? branch.slice(0, 12) : null,
  };
}

export type AuditRow = {
  id: string;
  heading: string;
  section: string;
  createdAt: string;
  posterId: string | null;
  posterEmail: string | null;
  posterName: string | null;
  hidden: boolean;
};

/** Owner-only. The ONLY read path that selects `user_id`. */
export async function getAuditPosts(search: string): Promise<AuditRow[]> {
  const db = getDb();
  const needle = search.trim();

  const rows = await db
    .select({
      id: samacharPosts.id,
      heading: samacharPosts.heading,
      section: samacharPosts.section,
      createdAt: samacharPosts.createdAt,
      hidden: samacharPosts.hidden,
      posterId: samacharPosts.userId,
      posterEmail: users.email,
      posterName: users.name,
    })
    .from(samacharPosts)
    .leftJoin(users, eq(users.id, samacharPosts.userId))
    // A `%` typed into the search box must be a character, not a wildcard.
    .where(
      needle
        ? ilike(
            samacharPosts.heading,
            `%${needle.replace(/[\\%_]/g, (match) => `\\${match}`)}%`,
          )
        : undefined,
    )
    .orderBy(desc(samacharPosts.createdAt))
    .limit(100);

  return rows.map((row) => ({
    id: row.id,
    heading: row.heading,
    section: row.section,
    createdAt: row.createdAt.toISOString(),
    posterId: row.posterId,
    posterEmail: row.posterEmail,
    posterName: row.posterName,
    hidden: row.hidden,
  }));
}
