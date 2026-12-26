/**
 * Demo world for a working app before launch.
 *
 *   pnpm db:seed:demo     (re-runnable; wipes and rebuilds demo rows only)
 *   pnpm db:demo:clean    (removes every is_demo row and everything they made)
 *
 * Ten profiles per metro, so whichever college a new student picks, Discover
 * has people in it. A handful also like every real account, so "They liked you"
 * and match-on-swipe work immediately.
 *
 * Everything is built in memory and written in a few bulk statements: the
 * database may be a different continent away, and 2,000 round trips is not a
 * seed script.
 */
import { existsSync, readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  BIOS,
  BRANCHES,
  CHAT_LINES,
  DEMO_PHOTOS,
  dobForAge,
  FIRST_NAMES,
  LAST_NAMES,
  mulberry32,
  pick,
  PROMPT_SETS,
} from "./demo-data";
import {
  colleges,
  likes,
  matches,
  messages,
  photos,
  profiles,
  users,
} from "../lib/db/schema";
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

function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

type DemoProfile = {
  id: string;
  name: string;
  collegeId: number;
  metro: string;
};

async function main(): Promise<void> {
  loadEnvLocal();
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Add it to .env.local first.");
  await assertDatabaseTarget({ url, operation: "seed-demo" });

  const client = postgres(url, { max: 1, prepare: false });
  const db = drizzle(client, { casing: "snake_case" });

  console.log("removing previous demo world…");
  await client`delete from users where is_demo = true`;

  const collegeRows = await db
    .select({ id: colleges.id, metro: colleges.metro })
    .from(colleges);

  const byMetro = new Map<string, number[]>();
  for (const college of collegeRows) {
    byMetro.set(college.metro, [...(byMetro.get(college.metro) ?? []), college.id]);
  }

  const random = mulberry32(20261128);
  const demo: DemoProfile[] = [];

  const userRows: (typeof users.$inferInsert)[] = [];
  const profileRows: (typeof profiles.$inferInsert)[] = [];
  const photoRows: (typeof photos.$inferInsert)[] = [];

  let counter = 0;
  for (const [metro, collegeIds] of byMetro) {
    // Enough to keep swiping for a while without swiping through the metro:
    // four per metro left a demo deck empty after two sessions.
    for (let index = 0; index < 10; index += 1) {
      counter += 1;
      const id = crypto.randomUUID();
      const collegeId = pick(random, collegeIds);
      const name = `${pick(random, FIRST_NAMES)} ${pick(random, LAST_NAMES)}`;
      const photo = DEMO_PHOTOS[(counter - 1) % DEMO_PHOTOS.length] ?? DEMO_PHOTOS[0];

      userRows.push({
        id,
        name,
        email: `demo${counter}.${metro.toLowerCase().replace(/[^a-z]/g, "")}@demo.clgwalamatch.test`,
        emailVerified: true,
        dob: dobForAge(18 + Math.floor(random() * 6), random),
        ageVerifiedAt: new Date(),
        gender: counter % 10 === 0 ? "other" : counter % 2 === 0 ? "woman" : "man",
        collegeId,
        isDemo: true,
      });

      const prompts = Array.from({ length: 3 }, (_, promptIndex) => {
        const set = PROMPT_SETS[(counter + promptIndex) % PROMPT_SETS.length];
        if (!set) throw new Error("missing prompt set");
        return { question: set.question, answer: pick(random, set.answers) };
      });

      profileRows.push({
        userId: id,
        year: 1 + Math.floor(random() * 4),
        branch: pick(random, BRANCHES),
        heightCm: 155 + Math.floor(random() * 30),
        prompts,
        lookingFor: pick(random, ["dating", "friends", "see-where-it-goes"] as const),
        ageMin: 18,
        ageMax: 32,
        bio: pick(random, BIOS),
      });

      photoRows.push({
        userId: id,
        r2Key: `demo/${photo.replace("/demo/", "")}`,
        url: photo,
        ord: 0,
        reviewed: true,
      });

      demo.push({ id, name, collegeId, metro });
    }
  }

  async function chunked<T>(
    rows: T[],
    size: number,
    write: (batch: T[]) => Promise<unknown>,
  ) {
    for (let start = 0; start < rows.length; start += size) {
      await write(rows.slice(start, start + size));
    }
  }

  await chunked(userRows, 200, (batch) =>
    db.insert(users).values(batch).onConflictDoNothing(),
  );
  await chunked(profileRows, 200, (batch) => db.insert(profiles).values(batch));
  await chunked(photoRows, 200, (batch) => db.insert(photos).values(batch));

  console.log(`created ${demo.length} demo profiles across ${byMetro.size} metros`);

  // Demo matches + conversations, so chat isn't an empty shell.
  const likeRows: (typeof likes.$inferInsert)[] = [];
  const matchRows: (typeof matches.$inferInsert)[] = [];
  const messageRows: (typeof messages.$inferInsert)[] = [];
  const matchPairs = new Set<string>();
  let messageCount = 0;

  for (let index = 0; index < demo.length; index += 1) {
    const a = demo[index];
    const b = demo[index + 1];
    if (!a || !b || a.metro !== b.metro) continue;

    likeRows.push({
      fromUser: a.id,
      toUser: b.id,
      note: pick(random, ["Your prompts made me laugh", "Same canteen order, obviously"]),
    });
    likeRows.push({ fromUser: b.id, toUser: a.id });

    const [userA, userB] = orderedPair(a.id, b.id);
    const pairKey = `${userA}:${userB}`;
    if (matchPairs.has(pairKey)) continue;
    matchPairs.add(pairKey);

    const matchId = crypto.randomUUID();
    matchRows.push({ id: matchId, userA, userB });

    const lines = 2 + Math.floor(random() * 3);
    for (let line = 0; line < lines; line += 1) {
      messageRows.push({
        matchId,
        sender: line % 2 === 0 ? a.id : b.id,
        body: pick(random, CHAT_LINES),
        readAt: new Date(),
      });
      messageCount += 1;
    }
  }

  await chunked(likeRows, 300, (batch) =>
    db.insert(likes).values(batch).onConflictDoNothing(),
  );
  await chunked(matchRows, 200, (batch) =>
    db.insert(matches).values(batch).onConflictDoNothing(),
  );
  if (messageRows.length > 0) {
    await chunked(messageRows, 300, (batch) => db.insert(messages).values(batch));
  }

  // Inbound likes for every real account: instant likes and an easy first match.
  const realUsers = await db
    .select({ id: users.id, metro: colleges.metro })
    .from(users)
    .leftJoin(colleges, sql`${colleges.id} = ${users.collegeId}`)
    .where(sql`${users.isDemo} = false and ${users.deletedAt} is null`);

  const inboundRows: (typeof likes.$inferInsert)[] = [];
  for (const real of realUsers) {
    const sameMetro = demo.filter((person) => person.metro === real.metro);
    const pool = sameMetro.length >= 2 ? sameMetro : demo;
    for (const person of pool.slice(0, 6)) {
      if (person.id === real.id) continue;
      inboundRows.push({
        fromUser: person.id,
        toUser: real.id,
        note:
          random() > 0.5
            ? pick(random, [
                "Your bio is a whole personality",
                "Same college, same struggle",
              ])
            : null,
      });
    }
  }

  if (inboundRows.length > 0) {
    await chunked(inboundRows, 300, (batch) =>
      db.insert(likes).values(batch).onConflictDoNothing(),
    );
  }

  console.log(
    `linked ${matchPairs.size} demo matches · ${messageCount} messages · ${inboundRows.length} likes waiting for ${realUsers.length} real account(s)`,
  );

  const counts = await client<
    { demo_users: string; demo_photos: string; likes: string }[]
  >`
    select
      (select count(*) from users where is_demo = true)::text as demo_users,
      (select count(*) from photos p join users u on u.id = p.user_id where u.is_demo = true)::text as demo_photos,
      (select count(*) from likes)::text as likes
  `;

  console.log("demo world ready:", counts[0]);

  await client.end();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
