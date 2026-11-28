/**
 * Idempotent seed: upserts the college list. Safe to run repeatedly.
 *   pnpm db:seed
 */
import { existsSync, readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { COLLEGES, METROS } from "../lib/db/seed/colleges";
import { colleges } from "../lib/db/schema";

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
  if (!url) {
    throw new Error("DATABASE_URL is not set. Add it to .env.local first.");
  }

  const client = postgres(url, { max: 1, prepare: false });
  const db = drizzle(client);

  await db
    .insert(colleges)
    .values(COLLEGES)
    .onConflictDoUpdate({
      target: colleges.id,
      set: {
        name: sql`excluded.name`,
        city: sql`excluded.city`,
        state: sql`excluded.state`,
        metro: sql`excluded.metro`,
        studentsApprox: sql`excluded.students_approx`,
        verified: sql`excluded.verified`,
      },
    });

  const rows = await client<{ count: string }[]>`
    select count(*)::text as count from colleges
  `;
  const count = rows[0]?.count ?? "0";

  console.log(
    `seeded ${COLLEGES.length} colleges across ${METROS.length} metros (table now has ${count} rows)`,
  );

  await client.end();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
