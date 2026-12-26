/**
 * Emits the DAU x workload zero-cost capacity forecast JSON and Markdown.
 *
 *   pnpm tsx scripts/chatmesh/capacity-forecast.ts
 *   pnpm tsx scripts/chatmesh/capacity-forecast.ts --update-docs
 *
 * Report tables must come from this script; do not edit forecast numbers by
 * hand inside the Markdown report markers.
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
  buildCapacityForecastReport,
  renderCapacityForecastMarkdown,
  replaceGeneratedCapacityBlock,
} from "@/lib/chatmesh/infra/capacity-forecast-report";

const args = process.argv.slice(2);
const periodStart = new Date(
  Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
);
const report = buildCapacityForecastReport({ periodStart });
const markdown = renderCapacityForecastMarkdown(report);

const outPath =
  process.env.CAPACITY_FORECAST_OUT ?? ".secrets/final-capacity-forecast.json";
const markdownPath =
  process.env.CAPACITY_FORECAST_MD_OUT ?? ".secrets/final-capacity-forecast.md";
writeFileSync(outPath, JSON.stringify(report, null, 2));
writeFileSync(markdownPath, `${markdown}\n`);

if (args.includes("--update-docs")) {
  const docs = [
    "docs/chatmesh/final-capacity-report.md",
    "docs/chatmesh/final-production-gate-report.md",
  ];
  for (const path of docs) {
    const current = readFileSync(path, "utf8");
    writeFileSync(path, replaceGeneratedCapacityBlock(current, markdown));
    console.log(`updated ${path}`);
  }
}

console.log(
  JSON.stringify(
    {
      outPath,
      markdownPath,
      formulaVersion: report.formulaVersion,
      rows: report.rows.map((row) => ({
        dau: row.dau,
        workload: row.workload,
        activeHoursPerDay: row.activeHoursPerDay,
        standbyActiveHoursPerDay: row.standbyActiveHoursPerDay,
        perNodeComputeCuHoursMonth: row.perNodeComputeCuHoursMonth,
        standbyReplicationComputeCuHoursMonth: row.standbyReplicationComputeCuHoursMonth,
        hardCapExhaustionDay: row.hardCapExhaustionDay,
        safeBudgetExhaustionDay: row.safeBudgetExhaustionDay,
        storageGrowthGbPerNodeMonth: row.storageGrowthGbPerNodeMonth,
        storageAt30DaysGbPerNode: row.storageAt30DaysGbPerNode,
        storageSafeBudgetExhaustionDay: row.storageSafeBudgetExhaustionDay,
        storageHardCapExhaustionDay: row.storageHardCapExhaustionDay,
        clusterComputeCuHoursMonth: row.cluster.computeCuHoursMonth,
        clusterHardCapExhaustionDay: row.cluster.hardCapExhaustionDay,
        bottlenecks: row.bottlenecks,
      })),
    },
    null,
    2,
  ),
);
