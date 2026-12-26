/**
 * Preflight guard for `pnpm db:migrate` / `pnpm db:push`.
 * Validates classification and live database identity before drizzle-kit runs.
 */
import { loadChatmeshEnv } from "./env";
import {
  assertDatabaseTarget,
  describeDatabaseTarget,
} from "@/lib/chatmesh/safety/database-identity";

async function main() {
  loadChatmeshEnv();
  const operation = process.argv.includes("--push") ? "db:push" : "db:migrate";
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required for migrate/push");
  }
  const validation = await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation,
  });
  console.log(`db-target-ok ${describeDatabaseTarget(validation)}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
