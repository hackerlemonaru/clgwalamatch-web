/**
 * Removes every demo row. Real accounts, their photos, likes, matches and
 * messages are untouched (demo rows only ever point at demo users; real rows
 * that reference a demo user are deleted by the FK cascade, which is exactly
 * what "delete the test data" should do).
 *
 *   pnpm db:demo:clean
 */
import { existsSync, readFileSync } from "node:fs";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { events, users } from "../lib/db/schema";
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

async function main(): Promise<void> {
  loadEnvLocal();
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set.");
  await assertDatabaseTarget({ url, operation: "clean-demo" });

  const client = postgres(url, { max: 1, prepare: false });
  const db = drizzle(client, { casing: "snake_case" });

  // Demo events first: some may be hosted by a real account, so the user FK
  // cascade would not reach them.
  const removedEvents = await db
    .delete(events)
    .where(eq(events.isDemo, true))
    .returning({ id: events.id });
  if (removedEvents.length > 0) {
    console.log(`removed ${removedEvents.length} demo events`);
  }

  const demo = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`${users.isDemo} = true`);

  if (demo.length === 0) {
    console.log("no demo rows to remove");
  } else {
    await db.delete(users).where(
      inArray(
        users.id,
        demo.map((row) => row.id),
      ),
    );
    console.log(`removed ${demo.length} demo profiles and everything they created`);
  }

  const [remaining] = await client<{ users: string; photos: string }[]>`
    select (select count(*) from users)::text as users, (select count(*) from photos)::text as photos
  `;
  console.log("remaining:", remaining);

  await client.end();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
