/** Emits the DAU x workload zero-cost capacity forecast as JSON. */
import { writeFileSync } from "node:fs";
import { dauCapacityForecast } from "@/lib/chatmesh/infra/capacity-forecast";

const periodStart = new Date(
  Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
);
const rows = dauCapacityForecast({ periodStart });
const output = {
  generatedAt: new Date().toISOString(),
  periodStart: periodStart.toISOString(),
  provider: "neon-free",
  assumptions: {
    computeHoursPerProjectMonth: 100,
    storageGbPerProject: 1,
    minCu: 0.25,
    fixedSuspendSeconds: 300,
    reserveFraction: 0.25,
    baseStorageEstimateGb: 0.25,
    storageCapNote:
      "Neon Free: 100 CU-h/project/month, 1 GB storage/project, 20 GB total across projects; storage metric missing/zero on Free project API, so 0.25 GB is a labelled estimate, not a measured zero.",
  },
  rows,
};
const outPath =
  process.env.CAPACITY_FORECAST_OUT ?? ".secrets/final-capacity-forecast.json";
writeFileSync(outPath, JSON.stringify(output, null, 2));
console.log(
  JSON.stringify(
    {
      outPath,
      rows: rows.map((row) => ({
        dau: row.dau,
        workload: row.workload,
        activeHoursPerDay: row.activeHoursPerDay,
        perNodeComputeCuHoursMonth: row.perNodeComputeCuHoursMonth,
        remainingReservePerNodeCuHours: row.remainingReservePerNodeCuHours,
        exhaustionDate: row.exhaustionDate,
        storageGrowthGbPerNodeMonth: row.storageGrowthGbPerNodeMonth,
        storageDaysToFull: row.storageDaysToFull,
        bottlenecks: row.bottlenecks,
      })),
    },
    null,
    2,
  ),
);
