/**
 * Demo campus board. Re-runnable: it clears `events.is_demo` rows first, so the
 * board is never duplicated, and `pnpm db:demo:clean` removes these alongside
 * the demo profiles.
 *
 *   pnpm db:seed:events
 */
import { existsSync, readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { colleges, eventMembers, events, users } from "../lib/db/schema";
import { assertDatabaseTarget } from "../lib/chatmesh/safety/database-identity";

function loadEnvLocal(): void {
  for (const file of [".env.local", ".env"]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (!match) continue;
      const [, key, value] = match;
      if (key && value !== undefined && !process.env[key]) {
        process.env[key] = value.replace(/^["']|["']$/g, "");
      }
    }
    break;
  }
}

function at(days: number, hour: number, minutes = 0): Date {
  const date = new Date();
  date.setDate(date.getDate() + days);
  date.setHours(hour, minutes, 0, 0);
  return date;
}

const TEMPLATES = [
  {
    title: "SIH 2026 — need a Flutter dev and an ML person",
    description:
      "We have the idea, the deck and one backend dev. Missing a Flutter person who can ship a clean demo and someone who has actually trained a model before. 36 hours, campus wifi, unlimited chai. Bring your laptop and an extension cord.",
    kind: "hackathon",
    mode: "offline",
    venue: "Innovation Lab, Block C",
    startsAt: at(2, 9),
    endsAt: at(3, 21),
    capacity: 24,
    lookingFor: "team",
    tags: ["sih", "flutter", "ml"],
  },
  {
    title: "Filter coffee + bad poetry, Wednesday",
    description:
      "Three of us sit at the far table near the window and read the worst poems we wrote in first year. Come if you can handle second-hand embarrassment. No sign-up needed, just show up.",
    kind: "meetup",
    mode: "offline",
    venue: "Canteen, second floor",
    startsAt: at(3, 17, 30),
    capacity: 12,
    lookingFor: "members",
    tags: ["coffee", "poetry"],
  },
  {
    title: "Git for people who are scared of Git",
    description:
      "Branches, rebase, and how to undo the thing you just did. Laptop required, no prior knowledge assumed. We finish with everyone pushing a real pull request.",
    kind: "workshop",
    mode: "offline",
    venue: "CS Lab 1",
    startsAt: at(5, 15),
    endsAt: at(5, 17),
    capacity: 40,
    lookingFor: "anyone",
    tags: ["git", "beginners"],
  },
  {
    title: "5-a-side football, we need one keeper",
    description:
      "Weekly game behind the sports block. We have bibs, a ball and a keeper who broke a finger. If you can stand in goal for an hour we will love you forever.",
    kind: "sports",
    mode: "offline",
    venue: "Ground behind sports block",
    startsAt: at(1, 18),
    capacity: 12,
    lookingFor: "team",
    tags: ["football", "keeper"],
  },
  {
    title: "Open mic auditions — annual fest",
    description:
      "Two minutes, anything: stand-up, a song, spoken word, a magic trick that goes wrong. Selected acts get a slot on the main stage. Bring your own backing track on a pen drive.",
    kind: "culture",
    mode: "offline",
    venue: "Auditorium, main block",
    startsAt: at(7, 16),
    capacity: 60,
    lookingFor: "members",
    tags: ["openmic", "fest"],
  },
  {
    title: "Silent study room, 8pm to 11pm",
    description:
      "Phones face down, headphones on, four pomodoro rounds. We take a ten minute break together and then get back to it. Ends when the library closes.",
    kind: "study",
    mode: "offline",
    venue: "Library, quiet floor",
    startsAt: at(0, 20),
    endsAt: at(0, 23),
    capacity: 30,
    lookingFor: "anyone",
    tags: ["exams", "focus"],
  },
  {
    title: "Batch of '24 rooftop night",
    description:
      "Speaker, snacks, and the good view from the hostel roof. Online for the people who graduated and moved cities — we will video call in at 10.",
    kind: "party",
    mode: "offline",
    venue: "Hostel B rooftop",
    startsAt: at(4, 21),
    capacity: 50,
    lookingFor: "anyone",
    tags: ["reunion", "music"],
  },
] as const;

async function main(): Promise<void> {
  loadEnvLocal();
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set.");
  await assertDatabaseTarget({ url, operation: "seed-events" });

  const client = postgres(url, { max: 2, prepare: false });
  const db = drizzle(client, { casing: "snake_case" });

  await db.delete(events).where(eq(events.isDemo, true));

  const hosts = await db
    .select({
      id: users.id,
      collegeId: users.collegeId,
      city: colleges.city,
    })
    .from(users)
    .leftJoin(colleges, eq(users.collegeId, colleges.id))
    .where(eq(users.isDemo, true))
    .limit(200);

  if (hosts.length === 0) {
    console.log("no demo profiles yet — run `pnpm db:seed:demo` first");
    await client.end();
    return;
  }

  let created = 0;
  for (const [index, template] of TEMPLATES.entries()) {
    const host = hosts[index % hosts.length];
    if (!host) continue;

    const [event] = await db
      .insert(events)
      .values({
        hostId: host.id,
        title: template.title,
        description: template.description,
        kind: template.kind,
        mode: template.mode,
        venue: template.venue,
        city: host.city ?? "Bengaluru",
        startsAt: template.startsAt,
        endsAt: "endsAt" in template ? template.endsAt : null,
        capacity: template.capacity,
        lookingFor: template.lookingFor,
        tags: [...template.tags],
        collegeId: host.collegeId,
        isDemo: true,
      })
      .returning({ id: events.id });

    if (!event) continue;
    created += 1;

    const attendees = hosts
      .filter((candidate) => candidate.id !== host.id)
      .slice(index, index + 4)
      .map((candidate) => ({ eventId: event.id, userId: candidate.id, role: "going" }));

    await db
      .insert(eventMembers)
      .values([{ eventId: event.id, userId: host.id, role: "host" }, ...attendees])
      .onConflictDoNothing();
  }

  const [counts] = await client<{ events: string; members: string }[]>`
    select (select count(*) from events)::text as events,
           (select count(*) from event_members)::text as members
  `;
  console.log(`created ${created} demo events`, counts);

  // Sanity: the board is only useful if it is visible inside the default window.
  const [visible] = await client<{ upcoming: string }[]>`
    select count(*)::text as upcoming from events where starts_at >= now() - interval '8 hours'
  `;
  console.log(`upcoming: ${visible?.upcoming}`);

  await client.end();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
