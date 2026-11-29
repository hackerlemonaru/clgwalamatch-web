import { cache } from "react";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { colleges, eventMembers, events, users } from "@/lib/db/schema";

/**
 * Event read models. Two queries per screen, never one per card: counts and
 * membership are correlated sub-queries inside the single select.
 */

const hostPhoto = sql<string | null>`(
  select case when p.url is not null then p.url else '/api/media/' || p.r2_key end
  from photos p where p.user_id = ${users.id} and p.reviewed = true
  order by p.ord, p.created_at limit 1
)`;

export type EventSummary = {
  id: string;
  title: string;
  description: string;
  kind: string;
  mode: string;
  venue: string | null;
  city: string | null;
  link: string | null;
  startsAt: Date;
  endsAt: Date | null;
  capacity: number | null;
  lookingFor: string;
  tags: string[];
  banner: string | null;
  audience: string;
  going: number;
  joined: boolean;
  isMine: boolean;
  host: { userId: string; name: string; photo: string | null };
};

export type EventAttendee = {
  userId: string;
  name: string;
  photo: string | null;
  role: string;
};

function columns(viewerId: string) {
  return {
    id: events.id,
    title: events.title,
    description: events.description,
    kind: events.kind,
    mode: events.mode,
    venue: events.venue,
    city: events.city,
    link: events.link,
    startsAt: events.startsAt,
    endsAt: events.endsAt,
    capacity: events.capacity,
    lookingFor: events.lookingFor,
    tags: events.tags,
    bannerKey: events.bannerKey,
    audience: events.audience,
    going: sql<number>`(
      select count(*)::int from event_members em where em.event_id = ${events.id}
    )`,
    joined: sql<boolean>`exists (
      select 1 from event_members em
      where em.event_id = ${events.id} and em.user_id = ${viewerId}
    )`,
    hostId: events.hostId,
    hostName: users.name,
    hostPhoto,
  };
}

function shape(
  row: {
    id: string;
    title: string;
    description: string;
    kind: string;
    mode: string;
    venue: string | null;
    city: string | null;
    link: string | null;
    startsAt: Date;
    endsAt: Date | null;
    capacity: number | null;
    lookingFor: string;
    tags: string[];
    bannerKey: string | null;
    audience: string;
    going: number;
    joined: boolean;
    hostId: string;
    hostName: string;
    hostPhoto: string | null;
  },
  viewerId: string,
): EventSummary {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    kind: row.kind,
    mode: row.mode,
    venue: row.venue,
    city: row.city,
    link: row.link,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    capacity: row.capacity,
    lookingFor: row.lookingFor,
    tags: row.tags ?? [],
    banner: row.bannerKey
      ? `/api/media/${row.bannerKey.split("/").map(encodeURIComponent).join("/")}`
      : null,
    audience: row.audience ?? "metro",
    going: Number(row.going ?? 0),
    joined: Boolean(row.joined),
    isMine: row.hostId === viewerId,
    host: { userId: row.hostId, name: row.hostName, photo: row.hostPhoto },
  };
}

/** A "my campus" post is invisible outside that college; metro posts travel. */
function audienceFor(viewerId: string) {
  return sql`(
    ${events.audience} = 'metro'
    or ${events.collegeId} is null
    or ${events.collegeId} = (select u.college_id from users u where u.id = ${viewerId})
  )`;
}

export async function listEvents(
  viewerId: string,
  options: {
    kind?: string;
    mine?: boolean;
    /** Only events this person created. */
    hosted?: boolean;
    /** Only events they joined as a guest — hosting has its own list. */
    attending?: boolean;
  } = {},
): Promise<EventSummary[]> {
  const rows = await getDb()
    .select(columns(viewerId))
    .from(events)
    .innerJoin(users, eq(users.id, events.hostId))
    .where(
      and(
        // Keep events on screen until the evening they end, then let them go.
        gte(events.startsAt, sql`now() - interval '8 hours'`),
        audienceFor(viewerId),
        options.kind ? eq(events.kind, options.kind) : undefined,
        options.mine
          ? sql`exists (
              select 1 from event_members em
              where em.event_id = ${events.id} and em.user_id = ${viewerId}
            )`
          : undefined,
        options.hosted ? eq(events.hostId, viewerId) : undefined,
        options.attending
          ? sql`exists (
              select 1 from event_members em
              where em.event_id = ${events.id}
                and em.user_id = ${viewerId}
                and ${events.hostId} <> ${viewerId}
            )`
          : undefined,
      ),
    )
    .orderBy(asc(events.startsAt))
    .limit(40);

  return rows.map((row) => shape(row, viewerId));
}

export const getEvent = cache(
  async (
    id: string,
    viewerId: string,
  ): Promise<{ event: EventSummary; attendees: EventAttendee[] } | null> => {
    // The event row and its guest list do not depend on each other, so they run
    // together. React `cache` also makes generateMetadata and the page share
    // one read instead of querying the same event twice per open.
    const [rows, attendees] = await Promise.all([
      getDb()
        .select(columns(viewerId))
        .from(events)
        .innerJoin(users, eq(users.id, events.hostId))
        .where(and(eq(events.id, id), audienceFor(viewerId)))
        .limit(1),
      getDb()
        .select({
          userId: users.id,
          name: users.name,
          photo: hostPhoto,
          role: eventMembers.role,
        })
        .from(eventMembers)
        .innerJoin(users, eq(users.id, eventMembers.userId))
        .where(eq(eventMembers.eventId, id))
        .orderBy(asc(eventMembers.createdAt))
        .limit(60),
    ]);

    const [row] = rows;
    if (!row) return null;

    return { event: shape(row, viewerId), attendees };
  },
);

export async function eventsForCollege(
  collegeId: number,
  viewerId: string,
): Promise<EventSummary[]> {
  const rows = await getDb()
    .select(columns(viewerId))
    .from(events)
    .innerJoin(users, eq(users.id, events.hostId))
    .leftJoin(colleges, eq(colleges.id, events.collegeId))
    .where(
      and(
        gte(events.startsAt, sql`now() - interval '8 hours'`),
        eq(events.collegeId, collegeId),
      ),
    )
    .orderBy(asc(events.startsAt))
    .limit(6);

  return rows.map((row) => shape(row, viewerId));
}
