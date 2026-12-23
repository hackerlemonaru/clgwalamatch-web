/**
 * Database placement planner and registry record updater.
 *
 * Reads registered chat-store nodes, their latest quota samples and prints a
 * forecast plus the safe migration plan. Does NOT change DATABASE_URL, does
 * NOT migrate data and never promotes a replica. With --upsert it records the
 * current canonical/writer placement and any migration target in
 * `database_placements` for dashboard visibility.
 *
 * Usage:
 *   DATABASE_URL=postgres://... pnpm tsx scripts/chatmesh/db-placement.ts [--upsert]
 */
import { eq } from "drizzle-orm";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { getDb } from "@/lib/db";
import { databasePlacements, providerNodes } from "@/lib/db/schema";
import { combineAdmission } from "@/lib/chatmesh/quota/engine";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";
import {
  monthsUntilFull,
  planDatabasePlacement,
  type MigrationTarget,
  type SourceForecast,
} from "@/lib/chatmesh/infra/database-placement";

const UPSERT = process.argv.includes("--upsert");

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation: "db-placement",
  });
  const db = getDb();
  const nodes = await db.select().from(providerNodes);
  const chatNodes = nodes.filter((node) => node.roles.includes("chat-store"));

  const rows = await Promise.all(
    chatNodes.map(async (node) => {
      const assessments = await latestQuotaAssessments(db, node.id);
      const admission = combineAdmission(assessments);
      const storage = assessments.find(
        (item) => item.dimension === "database_storage_gb",
      );
      const usableStorageGb = storage?.usableRemaining ?? 0;
      const monthlyGrowth =
        typeof node.config.assumedMonthlyGrowthGb === "number"
          ? node.config.assumedMonthlyGrowthGb
          : 0.1;
      const projected = storage ? monthsUntilFull(usableStorageGb, monthlyGrowth) : 0;
      return {
        node,
        admission,
        usableStorageGb,
        monthlyGrowth,
        projected,
        raw: assessments,
      };
    }),
  );

  const usableNodes = rows.filter(
    (row) =>
      row.node.ownerApproved &&
      (row.node.state === "healthy" || row.node.state === "warning") &&
      (row.admission === "allow" || row.admission === "warn"),
  );
  const sourceRow =
    usableNodes.find((row) => row.node.roles.includes("core")) ??
    usableNodes[0] ??
    rows[0];
  if (!sourceRow) {
    console.log("no chat-store database nodes registered");
    process.exit(0);
  }

  const source: SourceForecast = {
    nodeId: sourceRow.node.id,
    admission: sourceRow.admission,
    usableStorageGb: sourceRow.usableStorageGb,
    monthsUntilFull: sourceRow.projected,
  };
  const targets: MigrationTarget[] = rows
    .filter((row) => row.node.id !== sourceRow.node.id)
    .map((row) => ({
      nodeId: row.node.id,
      name: row.node.name,
      state: row.node.state as MigrationTarget["state"],
      ownerApproved: row.node.ownerApproved,
      roles: row.node.roles,
      admission: row.admission,
      usableStorageGb: row.usableStorageGb,
      projectedMonthlyGrowthGb: row.monthlyGrowth,
    }));
  const plan = planDatabasePlacement({ source, targets });

  console.log(
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        databaseNodes: rows.map((row) => ({
          id: row.node.id,
          name: row.node.name,
          kind: row.node.kind,
          state: row.node.state,
          ownerApproved: row.node.ownerApproved,
          admission: row.admission,
          usableStorageGb: Math.round(row.usableStorageGb * 1000) / 1000,
          monthsUntilFull: Number.isFinite(row.projected)
            ? Math.round(row.projected * 10) / 10
            : null,
          dimensions: row.raw.map((item) => ({
            dimension: item.dimension,
            level: item.level,
            ratio:
              item.usageRatio === null ? null : Math.round(item.usageRatio * 1000) / 1000,
            usableRemaining:
              item.usableRemaining === null
                ? null
                : Math.round(item.usableRemaining * 1000) / 1000,
          })),
        })),
        plan,
      },
      null,
      2,
    ),
  );

  if (UPSERT) {
    const [existing] = await db
      .select()
      .from(databasePlacements)
      .where(eq(databasePlacements.partitionKey, "default"))
      .limit(1);
    const targetNodeId =
      plan.action === "prepare_migration"
        ? plan.targetNodeId
        : (existing?.migrationTargetNodeId ?? null);
    if (existing) {
      await db
        .update(databasePlacements)
        .set({
          canonicalNodeId: existing.canonicalNodeId ?? sourceRow.node.id,
          writerNodeId: existing.writerNodeId ?? sourceRow.node.id,
          migrationTargetNodeId: targetNodeId,
          migrationState:
            existing.migrationState === "steady" && plan.action === "prepare_migration"
              ? "planning"
              : existing.migrationState,
          replicationState:
            existing.replicationState === "unknown"
              ? "caught_up"
              : existing.replicationState,
          version: existing.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(databasePlacements.id, existing.id));
    } else {
      await db.insert(databasePlacements).values({
        partitionKey: "default",
        canonicalNodeId: sourceRow.node.id,
        writerNodeId: sourceRow.node.id,
        migrationTargetNodeId: targetNodeId,
        migrationState: plan.action === "prepare_migration" ? "planning" : "steady",
        replicationState: "caught_up",
        notes:
          "Single canonical writer; routing is via deployment DATABASE_URL, not per request.",
      });
    }
    console.log("database_placements updated (partition=default)");
  }
  process.exit(0);
}

main().catch((error) => {
  console.error("db-placement failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
