import { and, desc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import {
  blocks,
  colleges,
  conversationInbox,
  likes,
  matches,
  messages,
  mutes,
  photos,
  profiles,
  users,
} from "@/lib/db/schema";
import { ageFromDob } from "@/lib/dates";
import {
  meshAppRoutingEnabled,
  withConversationRead,
} from "@/lib/chatmesh/dbmesh/app-router";

/**
 * Read models for matches, conversations and profiles. Kept in one place so a
 * page never reaches into the schema with its own half-correct join.
 *
 * Phase 1: the chat list reads the `conversation_inbox` projection instead of
 * scanning every message row in every match; message reads are ordered by the
 * per-conversation sequence and bounded by keyset pagination.
 */

export type PersonSummary = {
  userId: string;
  name: string;
  age: number;
  collegeName: string | null;
  collegeCity: string | null;
  photo: string | null;
};

export type MatchSummary = PersonSummary & {
  matchId: string;
  matchedAt: Date;
  lastMessage: string | null;
  lastMessageAt: Date | null;
  lastFromMe: boolean;
  lastKind: string | null;
  muted: boolean;
  unread: number;
};

export type LikesYouEntry = PersonSummary & {
  note: string | null;
  likedAt: Date;
  prompts: { question: string; answer: string }[];
};

const primaryPhoto = sql<string | null>`(
  select case when p.url is not null then p.url else '/api/media/' || p.r2_key end
  from photos p where p.user_id = ${users.id} and p.reviewed = true and p.ord >= 0
  order by p.ord, p.created_at limit 1
)`;

function personColumns() {
  return {
    userId: users.id,
    name: users.name,
    dob: users.dob,
    collegeName: colleges.name,
    collegeCity: colleges.city,
    photo: primaryPhoto,
  };
}

const MAX_INBOX_ROWS = 200;

export async function getMatchesForUser(userId: string): Promise<MatchSummary[]> {
  const db = getDb();

  if (meshAppRoutingEnabled()) {
    const controlRows = await db
      .select({
        matchId: matches.id,
        matchedAt: matches.createdAt,
        userA: matches.userA,
        userB: matches.userB,
      })
      .from(matches)
      .where(or(eq(matches.userA, userId), eq(matches.userB, userId)))
      .orderBy(desc(matches.createdAt))
      .limit(MAX_INBOX_ROWS);
    if (controlRows.length === 0) return [];
    const otherIds = controlRows.map((row) =>
      row.userA === userId ? row.userB : row.userA,
    );
    const people = await db
      .select(personColumns())
      .from(users)
      .leftJoin(colleges, eq(users.collegeId, colleges.id))
      .where(inArray(users.id, otherIds));
    const peopleById = new Map(people.map((person) => [person.userId, person]));
    const partitionRows = await Promise.all(
      controlRows.map(async (row) => {
        const state = await withConversationRead(row.matchId, async (pdb) => {
          const [inbox] = await pdb
            .select({
              lastActivityAt: conversationInbox.lastActivityAt,
              lastMessageAt: conversationInbox.lastMessageAt,
              lastPreview: conversationInbox.lastPreview,
              lastFromMe: conversationInbox.lastFromMe,
              lastKind: conversationInbox.lastKind,
              unreadCount: conversationInbox.unreadCount,
            })
            .from(conversationInbox)
            .where(
              and(
                eq(conversationInbox.matchId, row.matchId),
                eq(conversationInbox.userId, userId),
              ),
            )
            .limit(1);
          const [mute] = await pdb
            .select({ userId: mutes.userId })
            .from(mutes)
            .where(and(eq(mutes.matchId, row.matchId), eq(mutes.userId, userId)))
            .limit(1);
          return { inbox: inbox ?? null, muted: Boolean(mute) };
        });
        return { row, state };
      }),
    );
    partitionRows.sort((a, b) => {
      const aTime = (a.state.inbox?.lastActivityAt ?? a.row.matchedAt).getTime();
      const bTime = (b.state.inbox?.lastActivityAt ?? b.row.matchedAt).getTime();
      return bTime - aTime;
    });
    return partitionRows.flatMap(({ row, state }) => {
      const otherId = row.userA === userId ? row.userB : row.userA;
      const person = peopleById.get(otherId);
      if (!person) return [];
      return [
        {
          userId: person.userId,
          name: person.name,
          collegeName: person.collegeName,
          collegeCity: person.collegeCity,
          photo: person.photo,
          age: ageFromDob(person.dob),
          matchId: row.matchId,
          matchedAt: row.matchedAt,
          lastMessage: state.inbox?.lastPreview ?? null,
          lastMessageAt: state.inbox?.lastMessageAt ?? null,
          lastFromMe: state.inbox?.lastFromMe ?? false,
          lastKind: state.inbox?.lastKind ?? null,
          muted: state.muted,
          unread: Number(state.inbox?.unreadCount ?? 0),
        },
      ];
    });
  }

  const rows = await db
    .select({
      matchId: matches.id,
      matchedAt: matches.createdAt,
      userA: matches.userA,
      userB: matches.userB,
      lastActivityAt: conversationInbox.lastActivityAt,
      lastMessageAt: conversationInbox.lastMessageAt,
      lastPreview: conversationInbox.lastPreview,
      lastFromMe: conversationInbox.lastFromMe,
      lastKind: conversationInbox.lastKind,
      unreadCount: conversationInbox.unreadCount,
    })
    .from(matches)
    .leftJoin(
      conversationInbox,
      and(
        eq(conversationInbox.matchId, matches.id),
        eq(conversationInbox.userId, userId),
      ),
    )
    .where(or(eq(matches.userA, userId), eq(matches.userB, userId)))
    .orderBy(
      desc(sql`coalesce(${conversationInbox.lastActivityAt}, ${matches.createdAt})`),
      desc(matches.createdAt),
    )
    .limit(MAX_INBOX_ROWS);

  if (rows.length === 0) return [];

  const otherIds = rows.map((row) => (row.userA === userId ? row.userB : row.userA));

  const [people, mutedRows] = await Promise.all([
    db
      .select(personColumns())
      .from(users)
      .leftJoin(colleges, eq(users.collegeId, colleges.id))
      .where(inArray(users.id, otherIds)),
    db.select({ matchId: mutes.matchId }).from(mutes).where(eq(mutes.userId, userId)),
  ]);

  const peopleById = new Map(people.map((person) => [person.userId, person]));
  const mutedSet = new Set(mutedRows.map((row) => row.matchId));

  return rows.flatMap((row) => {
    const otherId = row.userA === userId ? row.userB : row.userA;
    const person = peopleById.get(otherId);
    if (!person) return [];

    return [
      {
        userId: person.userId,
        name: person.name,
        collegeName: person.collegeName,
        collegeCity: person.collegeCity,
        photo: person.photo,
        age: ageFromDob(person.dob),
        matchId: row.matchId,
        matchedAt: row.matchedAt,
        lastMessage: row.lastPreview ?? null,
        lastMessageAt: row.lastMessageAt ?? null,
        lastFromMe: row.lastFromMe ?? false,
        lastKind: row.lastKind ?? null,
        muted: mutedSet.has(row.matchId),
        unread: Number(row.unreadCount ?? 0),
      },
    ];
  });
}

export async function getLikesYou(userId: string): Promise<LikesYouEntry[]> {
  const db = getDb();

  const inbound = await db
    .select({
      fromUser: likes.fromUser,
      note: likes.note,
      createdAt: likes.createdAt,
    })
    .from(likes)
    .where(
      and(
        eq(likes.toUser, userId),
        sql`not exists (select 1 from likes back where back.from_user = ${userId} and back.to_user = ${likes.fromUser})`,
        sql`not exists (select 1 from matches m where (m.user_a = ${userId} and m.user_b = ${likes.fromUser}) or (m.user_b = ${userId} and m.user_a = ${likes.fromUser}))`,
        sql`not exists (select 1 from blocks b where (b.blocker = ${userId} and b.blocked = ${likes.fromUser}) or (b.blocker = ${likes.fromUser} and b.blocked = ${userId}))`,
      ),
    )
    .orderBy(desc(likes.createdAt))
    .limit(30);

  if (inbound.length === 0) return [];

  const people = await db
    .select({
      ...personColumns(),
      prompts: profiles.prompts,
    })
    .from(users)
    .leftJoin(colleges, eq(users.collegeId, colleges.id))
    .leftJoin(profiles, eq(profiles.userId, users.id))
    .where(
      inArray(
        users.id,
        inbound.map((row) => row.fromUser),
      ),
    );

  const byId = new Map(people.map((person) => [person.userId, person]));

  return inbound.flatMap((like) => {
    const person = byId.get(like.fromUser);
    if (!person) return [];
    return [
      {
        userId: person.userId,
        name: person.name,
        age: ageFromDob(person.dob),
        collegeName: person.collegeName,
        collegeCity: person.collegeCity,
        photo: person.photo,
        note: like.note,
        likedAt: like.createdAt,
        prompts: person.prompts ?? [],
      },
    ];
  });
}

export type ChatPartner = PersonSummary & {
  matchId: string;
  prompts: { question: string; answer: string }[];
  bio: string | null;
  branch: string | null;
  year: number | null;
  blockedByMe: boolean;
  muted: boolean;
  /** Partner's read high watermark in this conversation's event sequence. */
  partnerReadSequence: number;
};

export async function getConversation(
  matchId: string,
  userId: string,
): Promise<ChatPartner | null> {
  const db = getDb();

  const [match] = await db
    .select({ id: matches.id, userA: matches.userA, userB: matches.userB })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);

  if (!match) return null;
  if (match.userA !== userId && match.userB !== userId) return null;

  const otherId = match.userA === userId ? match.userB : match.userA;

  const mesh = meshAppRoutingEnabled();
  let meshMuted = false;
  let meshReceiptRead = 0;
  if (mesh) {
    const partitionState = await withConversationRead(match.id, async (pdb) => {
      const [mute] = await pdb
        .select({ userId: mutes.userId })
        .from(mutes)
        .where(and(eq(mutes.matchId, match.id), eq(mutes.userId, userId)))
        .limit(1);
      const [receipt] = await pdb
        .select({ read: conversationInbox.lastReadSequence })
        .from(conversationInbox)
        .where(
          and(
            eq(conversationInbox.matchId, match.id),
            eq(conversationInbox.userId, otherId),
          ),
        )
        .limit(1);
      return { muted: Boolean(mute), read: Number(receipt?.read ?? 0) };
    });
    meshMuted = partitionState.muted;
    meshReceiptRead = partitionState.read;
  }

  const [personRows, blockedRows, mutedRows, receiptRows] = await Promise.all([
    db
      .select({
        ...personColumns(),
        prompts: sql<
          { question: string; answer: string }[]
        >`coalesce(${profiles.prompts}, '[]'::jsonb)`,
        bio: profiles.bio,
        branch: profiles.branch,
        year: profiles.year,
      })
      .from(users)
      .leftJoin(colleges, eq(users.collegeId, colleges.id))
      .leftJoin(profiles, eq(profiles.userId, users.id))
      .where(eq(users.id, otherId))
      .limit(1),
    db
      .select({ blocker: blocks.blocker })
      .from(blocks)
      .where(and(eq(blocks.blocker, userId), eq(blocks.blocked, otherId)))
      .limit(1),
    mesh
      ? Promise.resolve([{ userId: meshMuted ? userId : null }].filter((x) => x.userId))
      : db
          .select({ userId: mutes.userId })
          .from(mutes)
          .where(and(eq(mutes.matchId, match.id), eq(mutes.userId, userId)))
          .limit(1),
    mesh
      ? Promise.resolve([{ read: meshReceiptRead }])
      : db
          .select({ read: conversationInbox.lastReadSequence })
          .from(conversationInbox)
          .where(
            and(
              eq(conversationInbox.matchId, match.id),
              eq(conversationInbox.userId, otherId),
            ),
          )
          .limit(1),
  ]);

  const person = personRows[0];
  const blocked = blockedRows[0];
  const muted = mutedRows[0];
  const receipt = receiptRows[0];

  if (!person) return null;

  return {
    ...person,
    age: ageFromDob(person.dob),
    matchId: match.id,
    prompts: person.prompts ?? [],
    bio: person.bio ?? null,
    branch: person.branch ?? null,
    year: person.year ?? null,
    blockedByMe: Boolean(blocked),
    muted: Boolean(muted),
    partnerReadSequence: Number(receipt?.read ?? 0),
  };
}

export type ChatMessage = {
  id: string;
  body: string;
  sender: string;
  createdAt: Date;
  readAt: Date | null;
  kind: string;
  mediaKey: string | null;
  mediaMime: string | null;
  durationMs: number | null;
  editedAt: Date | null;
  deletedAt: Date | null;
  sequence: number;
  revision: number;
};

/**
 * Compatibility message read for the v1 poll endpoint. New clients use
 * `/api/chatmesh/sync` (ordered events) and `/api/chatmesh/conversations/:id/history`.
 *
 * - No `since`: the newest `limit` visible messages, returned ascending.
 * - `since`: messages at or after the timestamp, returned ascending by
 *   (created_at, id) with a bounded limit. The old query used a DESC limit and
 *   then reversed, which skipped the earliest missed rows when more than 200
 *   arrived and dropped rows sharing a timestamp. `>=` plus client-side dedupe
 *   by id makes equal timestamps safe.
 */
export async function getMessages(
  matchId: string,
  userId: string,
  sinceIso?: string | null,
  limit = 50,
): Promise<ChatMessage[]> {
  return withConversationRead(matchId, async (db) => {
    const [match] = await db
      .select({ id: matches.id, userA: matches.userA, userB: matches.userB })
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1);

    if (!match || (match.userA !== userId && match.userB !== userId)) return [];

    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const since = sinceIso ? new Date(sinceIso) : null;
    const after = since && !Number.isNaN(since.getTime()) ? since : null;

    const visible = sql`not exists (select 1 from message_hides h where h.message_id = ${messages.id} and h.user_id = ${userId})`;

    const columns = {
      id: messages.id,
      body: messages.body,
      sender: messages.sender,
      createdAt: messages.createdAt,
      readAt: messages.readAt,
      kind: messages.kind,
      mediaKey: messages.mediaKey,
      mediaMime: messages.mediaMime,
      durationMs: messages.durationMs,
      editedAt: messages.editedAt,
      deletedAt: messages.deletedAt,
      sequence: sql<number>`coalesce(${messages.sequence}, 0)`,
      revision: messages.revision,
    };

    if (after) {
      const rows = await db
        .select(columns)
        .from(messages)
        .where(
          and(eq(messages.matchId, matchId), gte(messages.createdAt, after), visible),
        )
        .orderBy(messages.createdAt, messages.id)
        .limit(bounded);
      return rows;
    }

    const rows = await db
      .select(columns)
      .from(messages)
      .where(and(eq(messages.matchId, matchId), visible))
      .orderBy(desc(messages.sequence), desc(messages.createdAt))
      .limit(bounded);

    return rows.reverse();
  });
}

export type OwnProfile = {
  userId: string;
  name: string;
  email: string;
  photo: string | null;
  photos: { id: string; url: string; ord: number }[];
  collegeName: string | null;
  collegeCity: string | null;
  collegeId: number | null;
  year: number | null;
  branch: string | null;
  heightCm: number | null;
  bio: string | null;
  lookingFor: string;
  ageMin: number;
  ageMax: number;
  prompts: { question: string; answer: string }[];
  age: number;
  banner: string | null;
  /** Dedicated avatar (photos row at ord -1), null when never uploaded. */
  avatar: string | null;
  interests: string[];
  hometown: string | null;
  lifestyle: Record<string, string>;
  living: string | null;
  games: string[];
};

export async function getOwnProfile(userId: string): Promise<OwnProfile | null> {
  const db = getDb();

  const [rows, allPhotos] = await Promise.all([
    db
      .select({
        userId: users.id,
        name: users.name,
        email: users.email,
        dob: users.dob,
        collegeId: users.collegeId,
        collegeName: colleges.name,
        collegeCity: colleges.city,
        year: profiles.year,
        branch: profiles.branch,
        heightCm: profiles.heightCm,
        bio: profiles.bio,
        lookingFor: profiles.lookingFor,
        ageMin: profiles.ageMin,
        ageMax: profiles.ageMax,
        prompts: profiles.prompts,
        bannerKey: profiles.bannerKey,
        interests: profiles.interests,
        hometown: profiles.hometown,
        lifestyle: profiles.lifestyle,
        living: profiles.living,
        games: profiles.games,
      })
      .from(users)
      .leftJoin(colleges, eq(users.collegeId, colleges.id))
      .leftJoin(profiles, eq(profiles.userId, users.id))
      .where(eq(users.id, userId))
      .limit(1),
    db
      .select({
        id: photos.id,
        url: sql<string>`case when ${photos.url} is not null then ${photos.url} else '/api/media/' || ${photos.r2Key} end`,
        ord: photos.ord,
        reviewed: photos.reviewed,
      })
      .from(photos)
      // Include ord = -1 (the dedicated avatar) so it can actually be found.
      // The old query filtered `ord >= 0` and then searched for `ord === -1`,
      // so `avatar` was always null.
      .where(eq(photos.userId, userId))
      .orderBy(photos.ord, photos.createdAt),
  ]);

  const row = rows[0];
  if (!row) return null;

  const avatar = allPhotos.find((photo) => photo.ord === -1)?.url ?? null;
  const gallery = allPhotos
    .filter((photo) => photo.ord >= 0)
    .map((photo) => ({ id: photo.id, url: photo.url, ord: photo.ord }));

  return {
    userId: row.userId,
    name: row.name,
    email: row.email,
    photo: gallery[0]?.url ?? null,
    photos: gallery,
    collegeName: row.collegeName,
    collegeCity: row.collegeCity,
    collegeId: row.collegeId,
    year: row.year,
    branch: row.branch,
    heightCm: row.heightCm,
    bio: row.bio,
    lookingFor: row.lookingFor ?? "see-where-it-goes",
    ageMin: row.ageMin ?? 18,
    ageMax: row.ageMax ?? 45,
    prompts: row.prompts ?? [],
    age: ageFromDob(row.dob),
    banner: row.bannerKey
      ? `/api/media/${row.bannerKey.split("/").map(encodeURIComponent).join("/")}`
      : null,
    avatar,
    interests: row.interests ?? [],
    hometown: row.hometown ?? null,
    lifestyle: row.lifestyle ?? {},
    living: row.living ?? null,
    games: row.games ?? [],
  };
}

export type BlockedPerson = { userId: string; name: string; photo: string | null };

export async function getBlockedUsers(userId: string): Promise<BlockedPerson[]> {
  return getDb()
    .select({ userId: users.id, name: users.name, photo: primaryPhoto })
    .from(blocks)
    .innerJoin(users, eq(users.id, blocks.blocked))
    .where(eq(blocks.blocker, userId));
}

export type ProfilePulse = {
  newMatches: number;
  totalMatches: number;
  sent: number;
  medianReplyMinutes: number | null;
  week: { day: string; active: boolean }[];
};

const WEEKDAY = ["S", "M", "T", "W", "T", "F", "S"];
const DAY_MS = 86_400_000;
const PULSE_MESSAGE_CAP = 1000;

/**
 * Bounded profile pulse. Match counts are aggregates; reply-time history is
 * capped at the newest 1000 messages from the last 45 days instead of loading
 * every message row in every thread.
 */
export async function getProfilePulse(userId: string): Promise<ProfilePulse> {
  const db = getDb();
  const now = Date.now();
  const weekStart = now - 7 * DAY_MS;

  const emptyWeek = Array.from({ length: 7 }, (_, index) => ({
    day: WEEKDAY[new Date(now - (6 - index) * DAY_MS).getUTCDay()] ?? "M",
    active: false,
  }));

  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      fresh: sql<number>`count(*) filter (where ${matches.createdAt} >= ${new Date(weekStart).toISOString()})::int`,
    })
    .from(matches)
    .where(or(eq(matches.userA, userId), eq(matches.userB, userId)));

  const totalMatches = Number(counts?.total ?? 0);
  if (totalMatches === 0) {
    return {
      newMatches: 0,
      totalMatches: 0,
      sent: 0,
      medianReplyMinutes: null,
      week: emptyWeek,
    };
  }

  const [recent, sentRow] = await Promise.all([
    db
      .select({
        matchId: messages.matchId,
        sender: messages.sender,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(
        and(
          sql`exists (select 1 from matches m where m.id = ${messages.matchId} and (m.user_a = ${userId} or m.user_b = ${userId}))`,
          isNull(messages.deletedAt),
          gte(messages.createdAt, new Date(now - 45 * DAY_MS)),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(PULSE_MESSAGE_CAP),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(
        and(
          eq(messages.sender, userId),
          isNull(messages.deletedAt),
          gte(messages.createdAt, new Date(weekStart)),
        ),
      ),
  ]);

  const rows = recent.reverse();
  const activeDays = new Set<string>();
  const replyGaps: number[] = [];
  const waitingSince = new Map<string, number>();

  for (const message of rows) {
    const at = message.createdAt.getTime();
    if (message.sender === userId) {
      if (at >= weekStart) activeDays.add(message.createdAt.toISOString().slice(0, 10));
      const since = waitingSince.get(message.matchId);
      if (since !== undefined) {
        replyGaps.push(at - since);
        waitingSince.delete(message.matchId);
      }
    } else {
      waitingSince.set(message.matchId, at);
    }
  }

  replyGaps.sort((a, b) => a - b);
  const median =
    replyGaps.length === 0 ? null : (replyGaps[Math.floor(replyGaps.length / 2)] ?? null);

  return {
    newMatches: Number(counts?.fresh ?? 0),
    totalMatches,
    sent: Number(sentRow[0]?.count ?? 0),
    medianReplyMinutes: median === null ? null : Math.round(median / 60_000),
    week: emptyWeek.map((cell, index) => {
      const key = new Date(now - (6 - index) * DAY_MS).toISOString().slice(0, 10);
      return { ...cell, active: activeDays.has(key) };
    }),
  };
}

/** Candidates who already liked the viewer: surfaced as "They liked you". */
export async function getDiscoveryHint(userId: string): Promise<number> {
  const [row] = await getDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(likes)
    .where(
      and(
        eq(likes.toUser, userId),
        sql`not exists (select 1 from likes back where back.from_user = ${userId} and back.to_user = ${likes.fromUser})`,
      ),
    );
  return Number(row?.count ?? 0);
}

export { isNull, ne };
