/**
 * Quota collector CLI: validates the database target, then runs the shared
 * collector (lib/chatmesh/quota/collector.ts) also used by the cloud task
 * endpoint.
 *
 * Usage:
 *   DATABASE_URL=postgres://... pnpm tsx scripts/chatmesh/collect-quota.ts
 */
import { writeFileSync } from "node:fs";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { snapshotDbMetrics, withDbFeature } from "@/lib/db/metrics";
import { runQuotaCollection } from "@/lib/chatmesh/quota/collector";

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is required (override it explicitly for local staging)",
    );
  }
  const target = await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation: "collect-quota",
  });
  console.log(`target: ${target.classification.role} fp=${target.identity.fingerprint}`);
  await runQuotaCollection();
}

withDbFeature("quota_collection", main)
  .then(() => {
    if (process.env.CHATMESH_METRICS_OUT) {
      writeFileSync(
        process.env.CHATMESH_METRICS_OUT,
        JSON.stringify(snapshotDbMetrics(), null, 2),
      );
    }
    // Exit explicitly: the HTTP/DB pools keep idle sockets for four minutes,
    // which exceeds the oneshot service start timeout even after all samples
    // are recorded.
    process.exit(0);
  })
  .catch((error) => {
    console.error(
      "collect-quota failed:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
