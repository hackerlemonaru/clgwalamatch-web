import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import {
  blocks,
  colleges,
  likes,
  matches,
  messages,
  mutes,
  photos,
  profiles,
  users,
} from "@/lib/db/schema";

/** "Delete for me" hides a bubble from one side; the other side keeps it. */
function visibleToViewer(userId: string) {
  return sql`not exists (
    select 1 from message_hides h
    where h.message_id = ${messages.id} and h.user_id = ${userId}
  )`;
}
import { ageFromDob } from "@/lib/dates";

/**
 * Read models for matches, conversations and profiles. Kept in one place so a
 * page never reaches into the schema with its own half-correct join.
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
  from photos p where p.user_id = ${users.id} and p.reviewed = true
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

export async function getMatchesForUser(userId: string): Promise<MatchSummary[]> {
  const db = getDb();

  const rows = await db
    .select({
      matchId: matches.id,
      matchedAt: matches.createdAt,
      userA: matches.userA,
      userB: matches.userB,
    })
    .from(matches)
    .where(or(eq(matches.userA, userId), eq(matches.userB, userId)))
    .orderBy(desc(matches.createdAt));

  if (rows.length === 0) return [];

  const otherIds = rows.map((row) => (row.userA === userId ? row.userB : row.userA));

  // The three reads below are independent: one census of the other people, one
  // pass over the messages in these threads, one mute lookup. Running them in
  // parallel turns three round trips into one — on a cold Neon connection that
  // is most of the "Chat takes a second" complaint.
  const [people, recent, mutedRows] = await Promise.all([
    db
      .select(personColumns())
      .from(users)
      .leftJoin(colleges, eq(users.collegeId, colleges.id))
      .where(inArray(users.id, otherIds)),
    db
      .select({
        matchId: messages.matchId,
        body: messages.body,
        sender: messages.sender,
        createdAt: messages.createdAt,
        readAt: messages.readAt,
        kind: messages.kind,
      })
      .from(messages)
      .where(
        and(
          inArray(
            messages.matchId,
            rows.map((row) => row.matchId),
          ),
          visibleToViewer(userId),
        ),
      )
      .orderBy(desc(messages.createdAt)),
    db.select({ matchId: mutes.matchId }).from(mutes).where(eq(mutes.userId, userId)),
  ]);

  const peopleById = new Map(people.map((person) => [person.userId, person]));

  const mutedSet = new Set(mutedRows.map((row) => row.matchId));

  const lastByMatch = new Map<string, (typeof recent)[number]>();
  const unreadByMatch = new Map<string, number>();
  for (const message of recent) {
    if (!lastByMatch.has(message.matchId)) lastByMatch.set(message.matchId, message);
    if (message.sender !== userId && message.readAt === null) {
      unreadByMatch.set(message.matchId, (unreadByMatch.get(message.matchId) ?? 0) + 1);
    }
  }

  return rows.flatMap((row) => {
    const otherId = row.userA === userId ? row.userB : row.userA;
    const person = peopleById.get(otherId);
    if (!person) return [];
    const last = lastByMatch.get(row.matchId) ?? null;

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
        lastMessage: last?.body ?? null,
        lastMessageAt: last?.createdAt ?? null,
        lastFromMe: last ? last.sender === userId : false,
        lastKind: last?.kind ?? null,
        muted: mutedSet.has(row.matchId),
        unread: unreadByMatch.get(row.matchId) ?? 0,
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
  /** Last time they opened this thread (i.e. read my messages), if ever. */
  partnerReadAt: Date | null;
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

  // Opening a chat used to be five sequential round trips (match, person,
  // block, mute, read receipt). Only the match lookup has to come first.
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
    db
      .select({ userId: mutes.userId })
      .from(mutes)
      .where(and(eq(mutes.matchId, match.id), eq(mutes.userId, userId)))
      .limit(1),
    db
      .select({ readAt: sql<Date | null>`max(${messages.readAt})` })
      .from(messages)
      .where(and(eq(messages.matchId, match.id), eq(messages.sender, userId))),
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
    partnerReadAt: receipt?.readAt ? new Date(receipt.readAt) : null,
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
};

export async function getMessages(
  matchId: string,
  userId: string,
  sinceIso?: string | null,
  limit = 200,
): Promise<ChatMessage[]> {
  const db = getDb();

  const [match] = await db
    .select({ id: matches.id, userA: matches.userA, userB: matches.userB })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);

  if (!match || (match.userA !== userId && match.userB !== userId)) return [];

  const since = sinceIso ? new Date(sinceIso) : null;
  const after = since && !Number.isNaN(since.getTime()) ? since : null;

  const rows = await db
    .select({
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
    })
    .from(messages)
    .where(
      and(
        eq(messages.matchId, matchId),
        after ? sql`${messages.createdAt} > ${after}` : undefined,
        visibleToViewer(userId),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(limit);

  return rows.reverse();
}

/**
 * Marks the other person's messages as read. A plain write, not a server
 * action: the thread page runs it during render, where revalidation is illegal.
 */
export async function markRead(matchId: string, userId: string): Promise<void> {
  await getDb()
    .update(messages)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(messages.matchId, matchId),
        ne(messages.sender, userId),
        isNull(messages.readAt),
      ),
    );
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
  interests: string[];
  hometown: string | null;
  lifestyle: Record<string, string>;
};

export async function getOwnProfile(userId: string): Promise<OwnProfile | null> {
  const db = getDb();

  // Profile row and photo gallery are independent reads; fire them together.
  const [rows, gallery] = await Promise.all([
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
      })
      .from(photos)
      .where(eq(photos.userId, userId))
      .orderBy(photos.ord, photos.createdAt),
  ]);

  const row = rows[0];
  if (!row) return null;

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
    interests: row.interests ?? [],
    hometown: row.hometown ?? null,
    lifestyle: row.lifestyle ?? {},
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

export { isNull };
