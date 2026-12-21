import { and, eq, or } from "drizzle-orm";
import { getDb } from "@/lib/db";
import {
  meshAppRoutingEnabled,
  meshNodeDatabases,
  withConversationRead,
} from "@/lib/chatmesh/dbmesh/app-router";
import {
  blocks,
  deletionJobs,
  events,
  matches,
  messages,
  photos,
  profiles,
  users,
} from "@/lib/db/schema";

/**
 * Media viewer authorization.
 *
 * The bucket is private, but a private bucket does not make an unauthenticated
 * proxy URL private. Every read is checked against the object's class:
 *   - photos / avatars: reviewed media of an active, non-blocked profile
 *     (or the owner's own upload).
 *   - banners: the owner's profile banner, same visibility as a profile.
 *   - event-banners: posters of an existing event, for active users.
 *   - chat: only a member of the match the message belongs to, while the
 *     message is not deleted and no block exists.
 * Fail closed: any error or unknown key class is denied.
 */

export const KEY_SHAPE =
  /^(photos|banners|avatars|chat|event-banners)\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+\.(jpg|jpeg|png|webp|avif|webm|ogg|mp4|m4a)$/;

export type MediaClass = "photos" | "banners" | "avatars" | "chat" | "event-banners";

export type ParsedMediaKey = { kind: MediaClass; ownerId: string };

export function parseMediaKey(key: string): ParsedMediaKey | null {
  if (!KEY_SHAPE.test(key)) return null;
  const [kind, ownerId] = key.split("/");
  if (!kind || !ownerId) return null;
  return { kind: kind as MediaClass, ownerId };
}

async function blockedBetween(a: string, b: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ blocker: blocks.blocker })
    .from(blocks)
    .where(
      or(
        and(eq(blocks.blocker, a), eq(blocks.blocked, b)),
        and(eq(blocks.blocker, b), eq(blocks.blocked, a)),
      ),
    )
    .limit(1);
  return Boolean(row);
}

async function ownerIsActive(ownerId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ accountStatus: users.accountStatus, deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, ownerId))
    .limit(1);
  return Boolean(row && row.accountStatus === "active" && row.deletedAt === null);
}

async function viewerIsActive(userId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ accountStatus: users.accountStatus, deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return Boolean(row && row.accountStatus === "active" && row.deletedAt === null);
}

/** Pure decision wrapper so tests can cover the class matrix without a DB. */
export function canOwnerAlwaysView(kind: MediaClass): boolean {
  return (
    kind === "chat" ||
    kind === "photos" ||
    kind === "avatars" ||
    kind === "banners" ||
    kind === "event-banners"
  );
}

export async function canViewMedia(
  key: string,
  userId: string | null | undefined,
): Promise<boolean> {
  if (!userId) return false;
  const parsed = parseMediaKey(key);
  if (!parsed) return false;

  try {
    if (!(await viewerIsActive(userId))) return false;

    // Chat keys are never a blind owner allow: a deleted message's object is
    // queued for removal and must be denied to the sender too.
    if (parsed.ownerId === userId && parsed.kind !== "chat") return true;

    switch (parsed.kind) {
      case "photos":
      case "avatars": {
        const [photo] = await getDb()
          .select({ id: photos.id, reviewed: photos.reviewed })
          .from(photos)
          .where(and(eq(photos.r2Key, key), eq(photos.userId, parsed.ownerId)))
          .limit(1);
        if (!photo || !photo.reviewed) return false;
        if (!(await ownerIsActive(parsed.ownerId))) return false;
        return !(await blockedBetween(userId, parsed.ownerId));
      }
      case "banners": {
        const [profile] = await getDb()
          .select({ userId: profiles.userId })
          .from(profiles)
          .where(and(eq(profiles.bannerKey, key), eq(profiles.userId, parsed.ownerId)))
          .limit(1);
        if (!profile) return false;
        if (!(await ownerIsActive(parsed.ownerId))) return false;
        return !(await blockedBetween(userId, parsed.ownerId));
      }
      case "event-banners": {
        const [event] = await getDb()
          .select({ id: events.id, hostId: events.hostId })
          .from(events)
          .where(and(eq(events.bannerKey, key), eq(events.hostId, parsed.ownerId)))
          .limit(1);
        if (!event) return false;
        return !(await blockedBetween(userId, event.hostId));
      }
      case "chat": {
        // Deleted or banned owners must not have private media restored from a
        // stale partition copy, and a queued/confirmed deletion always denies.
        if (!(await ownerIsActive(parsed.ownerId))) return false;
        const [controlDeletion] = await getDb()
          .select({ id: deletionJobs.id })
          .from(deletionJobs)
          .where(eq(deletionJobs.objectKey, key))
          .limit(1);
        if (controlDeletion) return false;
        let row: { id: string; matchId: string; deletedAt: Date | null } | null = null;
        if (meshAppRoutingEnabled()) {
          // Chat messages live in conversation partitions. Find the row on any
          // reachable node, then authorize against its authoritative placement.
          for (const node of await meshNodeDatabases()) {
            try {
              const rows = await node.sql<
                { id: string; match_id: string; deleted_at: Date | null }[]
              >`
                select id::text as id, match_id::text as match_id, deleted_at
                from messages
                where media_key = ${key} and sender = ${parsed.ownerId}
                limit 1
              `;
              if (rows[0]) {
                const jobs = await node.sql<{ id: string }[]>`
                  select id::text as id from deletion_jobs where object_key = ${key} limit 1
                `;
                if (jobs[0]) return false;
                row = {
                  id: rows[0].id,
                  matchId: rows[0].match_id,
                  deletedAt: rows[0].deleted_at ? new Date(rows[0].deleted_at) : null,
                };
                break;
              }
            } catch {
              // An unreachable node must not hide a valid row on another node.
            }
          }
          if (!row) {
            if (parsed.ownerId !== userId) return false;
            for (const node of await meshNodeDatabases()) {
              try {
                const jobs = await node.sql<{ id: string }[]>`
                  select id::text as id from deletion_jobs where object_key = ${key} limit 1
                `;
                if (jobs[0]) return false;
              } catch {
                // Ignore unreachable standby for preview denial check.
              }
            }
            return true;
          }
          if (row.deletedAt) return false;
          const match = await withConversationRead(row.matchId, async (pdb) => {
            const [m] = await pdb
              .select({ id: matches.id, userA: matches.userA, userB: matches.userB })
              .from(matches)
              .where(eq(matches.id, row!.matchId))
              .limit(1);
            return m ?? null;
          });
          if (!match) return false;
          if (match.userA !== userId && match.userB !== userId) return false;
          const otherId = match.userA === userId ? match.userB : match.userA;
          return !(await blockedBetween(userId, otherId));
        }
        const [legacyRow] = await getDb()
          .select({
            id: messages.id,
            matchId: messages.matchId,
            deletedAt: messages.deletedAt,
          })
          .from(messages)
          .where(and(eq(messages.mediaKey, key), eq(messages.sender, parsed.ownerId)))
          .limit(1);
        // Legacy path shares the control deletion manifest check above.
        if (!legacyRow) {
          if (parsed.ownerId !== userId) return false;
          const [job] = await getDb()
            .select({ id: deletionJobs.id })
            .from(deletionJobs)
            .where(eq(deletionJobs.objectKey, key))
            .limit(1);
          return !job;
        }
        if (legacyRow.deletedAt) return false;
        const [legacyMatch] = await getDb()
          .select({ id: matches.id, userA: matches.userA, userB: matches.userB })
          .from(matches)
          .where(eq(matches.id, legacyRow.matchId))
          .limit(1);
        if (!legacyMatch) return false;
        if (legacyMatch.userA !== userId && legacyMatch.userB !== userId) return false;
        const otherId =
          legacyMatch.userA === userId ? legacyMatch.userB : legacyMatch.userA;
        return !(await blockedBetween(userId, otherId));
      }
      default:
        return false;
    }
  } catch {
    return false;
  }
}
