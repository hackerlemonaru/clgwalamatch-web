import { and, asc, desc, eq, isNull, ne, notInArray, sql, type SQL } from "drizzle-orm";
import { moderatedUserIds } from "@/lib/admin/account-status";
import { getDb } from "@/lib/db";
import { colleges, profiles, users } from "@/lib/db/schema";
import { ageFromDob } from "@/lib/dates";
import {
  decodeCursor,
  encodeCursor,
  type DiscoveryIntent,
  type ViewerContext,
} from "./eligibility";

/**
 * Discovery read path.
 *
 * Ranking used to happen in JS over every profile in the metro: one row per
 * student, five correlated sub-queries each, then a sort. That is the query
 * that made the Discover tab slow and got worse every day.
 *
 * Now the maths runs once, in SQL, as a single ordered expression: campus
 * proximity, intent agreement, profile completeness, recent activity and
 * "they already liked you". Postgres returns only the next page, so the page
 * cost is constant no matter how many students join.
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
  score: number;
  cursor: string;
};

export type DiscoveryPage = { cards: DiscoveryCard[]; nextCursor: string | null };

export type Viewer = ViewerContext & {
  name: string;
  /** Readiness for the deck, so the page does not need two more queries. */
  ready: boolean;
};

const photoUrls = sql<string[]>`coalesce((
  select json_agg(
    case when p.url is not null then p.url else '/api/media/' || p.r2_key end
    order by p.ord, p.created_at
  )
  from photos p where p.user_id = ${users.id} and p.reviewed = true
), '[]'::json)`;

const candidateAge = sql<number>`coalesce(date_part('year', age(${users.dob}))::int, 0)`;

/**
 * The ranking, in one place. Everything is additive so it can be ordered and
 * paged on directly by Postgres.
 *
 *   3.0  same college          (the strongest signal on a campus app)
 *   2.0  same metro
 *   1.5  they already liked you (fastest path to a match)
 *   0.5  same intent
 *   0-1  profile completeness
 *   0.3  profile touched in the last week (they are still around)
 */
function scoreSql(viewer: Viewer): SQL<number> {
  const collegeId = viewer.collegeId ?? -1;
  const metro = viewer.metro ?? "";
  return sql<number>`(
    case when ${users.collegeId} = ${collegeId} then 3.0::float8 else 0.0::float8 end
    + case when ${colleges.metro} = ${metro} and ${users.collegeId} is distinct from ${collegeId}
        then 2.0::float8 else 0.0::float8 end
    + case when exists (
        select 1 from likes ml where ml.from_user = ${users.id} and ml.to_user = ${viewer.userId}
      ) then 1.5::float8 else 0.0::float8 end
    + case when ${profiles.lookingFor} = ${viewer.intent} then 0.5::float8 else 0.0::float8 end
    + (
        case when length(coalesce(${profiles.bio}, '')) > 0 then 1 else 0 end
        + case when jsonb_array_length(coalesce(${profiles.prompts}, '[]'::jsonb)) >= 3 then 1 else 0 end
        + case when ${profiles.year} is not null then 1 else 0 end
        + case when ${profiles.branch} is not null then 1 else 0 end
        + case when ${users.collegeId} is not null then 1 else 0 end
      ) / 6.0
    + case when ${profiles.updatedAt} > now() - interval '7 days' then 0.3::float8 else 0.0::float8 end
  )`;
}

/** One request: viewer context + whether their own profile can enter the deck. */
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
      year: profiles.year,
      prompts: profiles.prompts,
      photoCount: sql<number>`(
        select count(*)::int from photos p where p.user_id = ${users.id} and p.reviewed = true
      )`,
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

  const promptCount = Array.isArray(row.prompts) ? row.prompts.length : 0;

  return {
    userId: row.userId,
    name: row.name,
    collegeId: row.collegeId ?? null,
    metro: row.metro ?? null,
    ageMin: Number(row.ageMin ?? 18),
    ageMax: Number(row.ageMax ?? 45),
    intent,
    ready: Boolean(row.year) && promptCount >= 3 && Number(row.photoCount ?? 0) > 0,
  };
}

export async function discoverBatch(
  viewer: Viewer,
  cursorRaw: string | null,
  limit = 12,
): Promise<DiscoveryPage> {
  const cursor = decodeCursor(cursorRaw);
  const score = scoreSql(viewer);
  // Frozen and banned accounts never enter the deck, and never see anyone.
  const moderated = await moderatedUserIds();

  const location =
    viewer.collegeId !== null || viewer.metro !== null
      ? sql`(${users.collegeId} = ${viewer.collegeId ?? -1} or ${colleges.metro} = ${viewer.metro ?? ""})`
      : undefined;

  const where = and(
    ne(users.id, viewer.userId),
    moderated.length > 0 ? notInArray(users.id, moderated) : undefined,
    isNull(users.deletedAt),
    sql`${users.dob} is not null`,
    // Age window, evaluated on the only side that matters (the candidate's).
    sql`date_part('year', age(${users.dob})) between ${viewer.ageMin} and ${viewer.ageMax}`,
    sql`exists (select 1 from photos p where p.user_id = ${users.id} and p.reviewed = true)`,
    location,
    sql`not exists (
      select 1 from blocks b
      where (b.blocker = ${viewer.userId} and b.blocked = ${users.id})
         or (b.blocker = ${users.id} and b.blocked = ${viewer.userId})
    )`,
    sql`not exists (
      select 1 from likes l where l.from_user = ${viewer.userId} and l.to_user = ${users.id}
    )`,
    sql`not exists (
      select 1 from passes pa
      where (pa.from_user = ${viewer.userId} and pa.to_user = ${users.id})
         or (pa.from_user = ${users.id} and pa.to_user = ${viewer.userId})
    )`,
    sql`not exists (
      select 1 from matches m
      where (m.user_a = ${viewer.userId} and m.user_b = ${users.id})
         or (m.user_b = ${viewer.userId} and m.user_a = ${users.id})
    )`,
    cursor
      ? sql`(${score} < ${cursor.score} or (${score} = ${cursor.score} and ${users.id} > ${cursor.userId}))`
      : undefined,
  );

  const rows = await getDb()
    .select({
      userId: users.id,
      name: users.name,
      age: candidateAge,
      collegeName: colleges.name,
      collegeCity: colleges.city,
      year: profiles.year,
      branch: profiles.branch,
      bio: profiles.bio,
      prompts: profiles.prompts,
      lookingFor: profiles.lookingFor,
      photos: photoUrls,
      likedYou: sql<boolean>`exists (
        select 1 from likes l where l.from_user = ${users.id} and l.to_user = ${viewer.userId}
      )`,
      score,
    })
    .from(users)
    .innerJoin(profiles, eq(profiles.userId, users.id))
    .leftJoin(colleges, eq(users.collegeId, colleges.id))
    .where(where)
    .orderBy(desc(score), asc(users.id))
    // One extra row tells us whether a next page exists, without a count(*).
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page.at(-1);

  return {
    cards: page.map((row) => {
      const lookingFor: DiscoveryIntent | null =
        row.lookingFor === "friends" ||
        row.lookingFor === "dating" ||
        row.lookingFor === "see-where-it-goes"
          ? row.lookingFor
          : null;

      return {
        userId: row.userId,
        name: row.name,
        age: Number(row.age ?? 0),
        year: row.year ?? null,
        branch: row.branch ?? null,
        collegeName: row.collegeName ?? null,
        collegeCity: row.collegeCity ?? null,
        prompts: row.prompts ?? [],
        bio: row.bio ?? null,
        lookingFor,
        photos: row.photos ?? [],
        likedYou: Boolean(row.likedYou),
        score: Number(row.score),
        cursor: encodeCursor({ score: Number(row.score), userId: row.userId }),
      };
    }),
    nextCursor:
      rows.length > limit && last
        ? encodeCursor({ score: Number(last.score), userId: last.userId })
        : null,
  };
}

/** Kept for callers that only have a DOB (demo data, tests). */
export function ageOf(dob: string | null): number {
  return ageFromDob(dob);
}
