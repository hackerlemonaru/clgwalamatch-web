/**
 * Authoritative offsite backup freshness check for operators.
 *
 * Usage:
 *   DATABASE_URL=postgres://... pnpm tsx scripts/chatmesh/backup-freshness.ts
 *
 * Exits 1 and prints an alert when the main prefix (`CHAT_BACKUP_PREFIX`,
 * default `backups/chatmesh`) has no daily object newer than 26 hours, the
 * latest backup_runs row failed, or the latest object/row disagree.
 */
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { checkAuthoritativeBackupFreshness } from "@/lib/chatmesh/backup/cloud-backup";

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation: "backup-freshness",
  });
  const result = await checkAuthoritativeBackupFreshness();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(
    "backup-freshness failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
