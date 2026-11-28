import { and, eq, isNull, ne, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { colleges, profiles, users } from "@/lib/db/schema";
import { ageFromDob } from "@/lib/dates";
import {
  compareCandidates,
  decodeCursor,
  encodeCursor,
  pageAfter,
  rankScore,
  type CandidateContext,
  type DiscoveryIntent,
  type ViewerContext,
} from "./eligibility";

/**
 * Discovery read path. All the rules live in ./eligibility (unit-tested); this
 * file only loads rows and shapes them. SQL filters cheaply, JS decides.
 */

export type DiscoveryCard = {
  userId: string;
  name: string;
  age: number;
  year: number | null;
  branch: string | null;
  collegeName: string | null;
  collegeCity: string | null;
  prompts: { question: string; answer: string }[];
  bio: string | null;
  lookingFor: DiscoveryIntent | null;
  photos: string[];
  likedYou: boolean;
  cursor: string;
};

export type DiscoveryPage = { cards: DiscoveryCard[]; nextCursor: string | null };

export type Viewer = ViewerContext & { name: string };

const photoUrls = sql<string[]>`coalesce((
  select array_agg(case when p.url is not null then p.url else '/api/media/' || p.r2_key end order by p.ord, p.created_at)
  from photos p where p.user_id = ${users.id} and p.reviewed = true
), '{}')`;

const reviewedPhotoCount = sql<number>`(
  select count(*)::int from photos p where p.user_id = ${users.id} and p.reviewed = true
)`;

const candidateAge = sql<number>`coalesce(date_part('year', age(${users.dob}))::int, 0)`;

function isBlocked(viewerId: string): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from blocks b
    where (b.blocker = ${viewerId} and b.blocked = ${users.id})
       or (b.blocker = ${users.id} and b.blocked = ${viewerId})
  )`;
}

function hasLiked(viewerId: string): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from likes l
    where (l.from_user = ${viewerId} and l.to_user = ${users.id})
       or (l.from_user = ${users.id} and l.to_user = ${viewerId})
  )`;
}

function likedMe(viewerId: string): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from likes l where l.from_user = ${users.id} and l.to_user = ${viewerId}
  )`;
}

function hasPassed(viewerId: string): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from passes pa
    where (pa.from_user = ${viewerId} and pa.to_user = ${users.id})
       or (pa.from_user = ${users.id} and pa.to_user = ${viewerId})
  )`;
}

function isMatched(viewerId: string): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from matches m
    where (m.user_a = ${viewerId} and m.user_b = ${users.id})
       or (m.user_a = ${users.id} and m.user_b = ${viewerId})
  )`;
}

export async function loadViewer(userId: string): Promise<Viewer | null> {
  const [row] = await getDb()
    .select({
      userId: users.id,
      name: users.name,
      collegeId: users.collegeId,
      metro: colleges.metro,
      ageMin: profiles.ageMin,
      ageMax: profiles.ageMax,
      lookingFor: profiles.lookingFor,
    })
    .from(users)
    .leftJoin(profiles, eq(profiles.userId, users.id))
    .leftJoin(colleges, eq(users.collegeId, colleges.id))
    .where(eq(users.id, userId))
    .limit(1);

  if (!row) return null;

  const intent: DiscoveryIntent =
    row.lookingFor === "friends" || row.lookingFor === "see-where-it-goes"
      ? row.lookingFor
      : "dating";

  return {
    userId: row.userId,
    name: row.name,
    collegeId: row.collegeId ?? null,
    metro: row.metro ?? null,
    ageMin: Number(row.ageMin ?? 18),
    ageMax: Number(row.ageMax ?? 45),
    intent,
  };
}

export async function discoverBatch(
  viewer: Viewer,
  cursorRaw: string | null,
  limit = 12,
): Promise<DiscoveryPage> {
  const locationFilter: SQL | undefined =
    viewer.collegeId !== null || viewer.metro !== null
      ? sql`(${users.collegeId} = ${viewer.collegeId ?? -1} or ${colleges.metro} = ${viewer.metro ?? ""})`
      : undefined;

  const rows = await getDb()
    .select({
      userId: users.id,
      name: users.name,
      dob: users.dob,
      collegeId: users.collegeId,
      metro: colleges.metro,
      collegeName: colleges.name,
      collegeCity: colleges.city,
      year: profiles.year,
      branch: profiles.branch,
      bio: profiles.bio,
      prompts: profiles.prompts,
      lookingFor: profiles.lookingFor,
      photos: photoUrls,
      reviewedPhotoCount,
      age: candidateAge,
      likedYou: likedMe(viewer.userId),
      blocked: isBlocked(viewer.userId),
      liked: hasLiked(viewer.userId),
      passed: hasPassed(viewer.userId),
      matched: isMatched(viewer.userId),
    })
    .from(users)
    .innerJoin(profiles, eq(profiles.userId, users.id))
    .leftJoin(colleges, eq(users.collegeId, colleges.id))
    .where(and(ne(users.id, viewer.userId), isNull(users.deletedAt), locationFilter));

  const candidates = rows.map((row) => {
    const lookingFor: DiscoveryIntent | null =
      row.lookingFor === "friends" ||
      row.lookingFor === "dating" ||
      row.lookingFor === "see-where-it-goes"
        ? row.lookingFor
        : null;

    const context: CandidateContext = {
      userId: row.userId,
      collegeId: row.collegeId ?? null,
      metro: row.metro ?? null,
      age: Number(row.age ?? ageFromDob(row.dob)),
      reviewedPhotoCount: Number(row.reviewedPhotoCount ?? 0),
      profileScore: profileScore({
        bio: row.bio,
        year: row.year,
        branch: row.branch,
        collegeId: row.collegeId,
        prompts: row.prompts ?? [],
        photos: row.photos ?? [],
      }),
      lookingFor,
      blocked: Boolean(row.blocked),
      liked: Boolean(row.liked),
      passed: Boolean(row.passed),
      matched: Boolean(row.matched),
      deleted: false,
    };

    return {
      ...context,
      name: row.name,
      year: row.year ?? null,
      branch: row.branch ?? null,
      collegeName: row.collegeName ?? null,
      collegeCity: row.collegeCity ?? null,
      prompts: row.prompts ?? [],
      bio: row.bio ?? null,
      photos: row.photos ?? [],
      likedYou: Boolean(row.likedYou),
      score: rankScore(viewer, context),
    };
  });

  const sorted = candidates
    .filter((candidate) => candidate.reviewedPhotoCount > 0)
    .sort((a, b) => compareCandidates(viewer, a, b));

  const cursor = decodeCursor(cursorRaw);
  const after = pageAfter(sorted, cursor);
  const slice = after.slice(0, limit);
  const last = slice.at(-1);

  return {
    cards: slice.map((candidate) => ({
      userId: candidate.userId,
      name: candidate.name,
      age: candidate.age,
      year: candidate.year,
      branch: candidate.branch,
      collegeName: candidate.collegeName,
      collegeCity: candidate.collegeCity,
      prompts: candidate.prompts,
      bio: candidate.bio,
      lookingFor: candidate.lookingFor,
      photos: candidate.photos,
      likedYou: candidate.likedYou,
      cursor: encodeCursor({ score: candidate.score, userId: candidate.userId }),
    })),
    nextCursor:
      after.length > limit && last
        ? encodeCursor({ score: last.score, userId: last.userId })
        : null,
  };
}

function profileScore(row: {
  bio: string | null;
  year: number | null;
  branch: string | null;
  collegeId: number | null;
  prompts: { question: string; answer: string }[];
  photos: string[];
}): number {
  const checks = [
    row.photos.length > 0,
    Boolean(row.bio),
    (row.prompts?.length ?? 0) >= 3,
    row.year !== null,
    Boolean(row.branch),
    row.collegeId !== null,
  ];
  return checks.filter(Boolean).length / checks.length;
}
