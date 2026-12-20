"use server";

import { and, eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireVerifiedUserId } from "@/lib/auth/guard";
import { fail, ok, type ActionResult } from "@/lib/contracts/result";
import { getDb } from "@/lib/db";
import { eventMembers, events, users } from "@/lib/db/schema";
import { EVENT_KIND_VALUES, LOOKING_FOR_VALUES } from "@/lib/events/meta";
import { logger, newRequestId } from "@/lib/observability/logger";
import { checkLimit } from "@/lib/ratelimit";
import { deleteObject } from "@/lib/storage/r2";

const createSchema = z.object({
  title: z.string().trim().min(4).max(120),
  description: z.string().trim().min(10).max(2000),
  kind: z.enum(EVENT_KIND_VALUES),
  mode: z.enum(["offline", "online"]),
  startsAt: z.string().min(10),
  endsAt: z.string().optional().nullable(),
  venue: z.string().trim().max(120).optional(),
  city: z.string().trim().max(60).optional(),
  link: z.string().trim().url().max(300).optional().or(z.literal("")),
  capacity: z.number().int().min(2).max(500).nullable().optional(),
  lookingFor: z.enum(LOOKING_FOR_VALUES).optional(),
  tags: z.array(z.string().trim().min(1).max(24)).max(5).optional(),
  /** Server-minted key from /api/events/banner. Never a URL. */
  bannerKey: z
    .string()
    .regex(/^event-banners\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+\.(jpg|jpeg|png|webp|avif)$/)
    .optional()
    .nullable(),
  /** campus = my college only, metro = everywhere in the city. */
  audience: z.enum(["campus", "metro"]).optional(),
});

export type CreateEventInput = z.infer<typeof createSchema>;

/**
 * Create an event. Everything is validated and clamped here: the form is a
 * convenience, this is the authority. The host is always taken from the
 * session, never from the payload.
 */
export async function createEvent(
  input: CreateEventInput,
): Promise<ActionResult<{ id: string }>> {
  const requestId = newRequestId();
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!(await checkLimit("event", userId))) return fail("RATE_LIMITED");

  const parsed = createSchema.safeParse(input);
  if (!parsed.success) {
    return fail("VALIDATION_FAILED", "Check the title, date and description.");
  }
  const data = parsed.data;

  const startsAt = new Date(data.startsAt);
  if (Number.isNaN(startsAt.getTime())) return fail("VALIDATION_FAILED", "Pick a date.");
  // An event in the past is a typo, not an event.
  if (startsAt.getTime() < Date.now() - 60 * 60 * 1000) {
    return fail("VALIDATION_FAILED", "That date has already passed. Pick a new one.");
  }

  const endsAt = data.endsAt ? new Date(data.endsAt) : null;
  if (endsAt && (Number.isNaN(endsAt.getTime()) || endsAt <= startsAt)) {
    return fail("VALIDATION_FAILED", "The end time has to be after the start time.");
  }

  if (data.mode === "offline" && !data.venue?.length) {
    return fail("VALIDATION_FAILED", "Where is it happening? Add a venue.");
  }
  if (data.mode === "online" && !data.link?.length) {
    return fail("VALIDATION_FAILED", "Add the link people should join.");
  }

  // A banner key is a claim about storage; only accept one under this user.
  if (data.bannerKey && !data.bannerKey.startsWith(`event-banners/${userId}/`)) {
    return fail("VALIDATION_FAILED", "That poster isn't yours. Upload it again.");
  }

  const db = getDb();
  const [host] = await db
    .select({ collegeId: users.collegeId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  const [created] = await db
    .insert(events)
    .values({
      hostId: userId,
      title: data.title,
      description: data.description,
      kind: data.kind,
      mode: data.mode,
      venue: data.venue?.length ? data.venue : null,
      city: data.city?.length ? data.city : null,
      link: data.link?.length ? data.link : null,
      collegeId: host?.collegeId ?? null,
      startsAt,
      endsAt,
      capacity: data.capacity ?? null,
      lookingFor: data.lookingFor ?? "anyone",
      tags: (data.tags ?? []).map((tag) => tag.toLowerCase()),
      bannerKey: data.bannerKey ?? null,
      audience: data.audience ?? "metro",
    })
    .returning({ id: events.id });

  if (!created) return fail("INTERNAL");

  // The host is a member from the first second; it is what makes "My events" work.
  await db
    .insert(eventMembers)
    .values({ eventId: created.id, userId, role: "host" })
    .onConflictDoNothing();

  logger.info("event_created", { requestId, userId, eventId: created.id });
  revalidatePath("/events");
  return ok({ id: created.id });
}

/** Join, respecting capacity. Idempotent: a double tap is one row. */
export async function joinEvent(input: {
  eventId: string;
  note?: string;
}): Promise<ActionResult<{ going: number }>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");
  if (!(await checkLimit("eventJoin", userId))) return fail("RATE_LIMITED");

  const parsed = z
    .object({ eventId: z.string().uuid(), note: z.string().trim().max(200).optional() })
    .safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const db = getDb();
  const [event] = await db
    .select({ id: events.id, capacity: events.capacity })
    .from(events)
    .where(eq(events.id, parsed.data.eventId))
    .limit(1);
  if (!event) return fail("NOT_FOUND");

  const result = await db.transaction(async (tx) => {
    // Serialise joins for this event so two last-seat taps cannot both win.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${event.id}))`);

    const [counted] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(eventMembers)
      .where(eq(eventMembers.eventId, event.id));
    const going = Number(counted?.count ?? 0);

    const [existing] = await tx
      .select({ userId: eventMembers.userId })
      .from(eventMembers)
      .where(and(eq(eventMembers.eventId, event.id), eq(eventMembers.userId, userId)))
      .limit(1);
    if (existing) return { going, joined: true };

    if (event.capacity && going >= event.capacity) return { going, joined: false };

    await tx
      .insert(eventMembers)
      .values({
        eventId: event.id,
        userId,
        role: "going",
        note: parsed.data.note?.length ? parsed.data.note : null,
      })
      .onConflictDoNothing();

    return { going: going + 1, joined: true };
  });

  if (!result.joined) {
    revalidatePath(`/events/${event.id}`);
    return fail("CONFLICT", "That event just filled up. Someone else got the last seat.");
  }

  logger.info("event_joined", { userId, eventId: event.id });
  revalidatePath("/events");
  revalidatePath(`/events/${event.id}`);
  return ok({ going: result.going });
}

export async function leaveEvent(input: {
  eventId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ eventId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const db = getDb();
  const [event] = await db
    .select({ hostId: events.hostId })
    .from(events)
    .where(eq(events.id, parsed.data.eventId))
    .limit(1);
  if (!event) return fail("NOT_FOUND");
  if (event.hostId === userId) {
    return fail(
      "CONFLICT",
      "You're hosting this. Delete the event instead of leaving it.",
    );
  }

  await db
    .delete(eventMembers)
    .where(
      and(eq(eventMembers.eventId, parsed.data.eventId), eq(eventMembers.userId, userId)),
    );

  revalidatePath("/events");
  revalidatePath(`/events/${parsed.data.eventId}`);
  return ok(null);
}

/** Host-only. Cascades to members. */
export async function deleteEvent(input: {
  eventId: string;
}): Promise<ActionResult<null>> {
  const userId = await requireVerifiedUserId();
  if (!userId) return fail("AUTH_UNAUTHENTICATED");

  const parsed = z.object({ eventId: z.string().uuid() }).safeParse(input);
  if (!parsed.success) return fail("VALIDATION_FAILED");

  const deleted = await getDb()
    .delete(events)
    .where(and(eq(events.id, parsed.data.eventId), eq(events.hostId, userId)))
    .returning({ id: events.id, bannerKey: events.bannerKey });

  if (deleted.length === 0) return fail("NOT_FOUND");

  // The row is gone, so nothing else will ever reference this poster.
  const posterKey = deleted[0]?.bannerKey;
  if (posterKey) await deleteObject(posterKey).catch(() => undefined);

  revalidatePath("/events");
  return ok(null);
}
