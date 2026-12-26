/**
 * Builds the capacity forecast JSON and Markdown tables from the tested
 * forecast functions. Reports must use this renderer so table numbers cannot
 * drift from the model through manual arithmetic.
 */
import {
  DEFAULT_ACTIVITY_WINDOW_HOURS_PER_DAY,
  DEFAULT_BASE_STORAGE_ESTIMATE_GB,
  DEFAULT_FORECAST_HORIZON_DAYS,
  DEFAULT_RESERVE_FRACTION,
  DEFAULT_STANDBY_REPLICATION_INTERVAL_SECONDS,
  NEON_FIXED_SUSPEND_SECONDS,
  PROVIDER_QUOTA_BOUNDARIES,
  dauCapacityForecast,
  type DauCapacityForecast,
} from "./capacity-forecast";
import { DEFAULT_CAPACITY_LIMITS } from "./capacity";

export type CapacityForecastReport = {
  generatedAt: string;
  periodStart: string;
  provider: "neon-free";
  formulaVersion: 2;
  assumptions: {
    computeHoursPerProjectMonth: number;
    storageGbPerProject: number;
    storageGbPerAccount: number;
    minCu: number;
    fixedSuspendSeconds: number;
    coldStartSecondsPerWake: number;
    reserveFraction: number;
    baseStorageEstimateGb: number;
    activityWindowHoursPerDay: number;
    standbyReplicationIntervalSeconds: number;
    horizonDays: number;
    clusterNodes: number;
    writerNodes: number;
    storageCapNote: string;
    modelNote: string;
  };
  quotaBoundaries: typeof PROVIDER_QUOTA_BOUNDARIES;
  rows: DauCapacityForecast[];
};

export function buildCapacityForecastReport(
  input: {
    periodStart?: Date;
    generatedAt?: Date;
  } = {},
): CapacityForecastReport {
  const periodStart =
    input.periodStart ??
    new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const rows = dauCapacityForecast({ periodStart });
  const limits = DEFAULT_CAPACITY_LIMITS;
  return {
    generatedAt: (input.generatedAt ?? new Date()).toISOString(),
    periodStart: periodStart.toISOString(),
    provider: "neon-free",
    formulaVersion: 2,
    assumptions: {
      computeHoursPerProjectMonth: limits.neonComputeHoursPerProjectMonth,
      storageGbPerProject: PROVIDER_QUOTA_BOUNDARIES.neon.project.storageGb,
      storageGbPerAccount: PROVIDER_QUOTA_BOUNDARIES.neon.account.storageGb,
      minCu: limits.averageActiveCu,
      fixedSuspendSeconds: NEON_FIXED_SUSPEND_SECONDS,
      coldStartSecondsPerWake: 2,
      reserveFraction: DEFAULT_RESERVE_FRACTION,
      baseStorageEstimateGb: DEFAULT_BASE_STORAGE_ESTIMATE_GB,
      activityWindowHoursPerDay: DEFAULT_ACTIVITY_WINDOW_HOURS_PER_DAY,
      standbyReplicationIntervalSeconds: DEFAULT_STANDBY_REPLICATION_INTERVAL_SECONDS,
      horizonDays: DEFAULT_FORECAST_HORIZON_DAYS,
      clusterNodes: 2,
      writerNodes: 1,
      storageCapNote:
        "Neon Free: 100 CU-h/project/month, 1 GB/project storage, 20 GB account storage shared across projects, 5 GB public transfer/project/month, 10 branches/project; storage metric missing/zero on the Free project API, so 0.25 GB is a labelled estimate per project, not measured zero.",
      modelNote:
        "Awake hours use Poisson coverage of session wakes inside a 16h diurnal activity window, with each wake covering session length + 5-minute autosuspend tail; overlapping tails count once. Standby replication compute assumes a 60s replication interval while the writer is active and accounts for the autosuspend tail. Compute and storage safe budgets use a 25% reserve; hard caps are the provider 100% limits.",
    },
    quotaBoundaries: PROVIDER_QUOTA_BOUNDARIES,
    rows,
  };
}

function day(value: number | null, noneLabel = ">30"): string {
  return value === null ? noneLabel : value.toFixed(1);
}

function num(value: number, digits = 2): string {
  return value.toFixed(digits);
}

function bottleneckLabel(row: DauCapacityForecast): string {
  if (row.bottlenecks.length === 0) return "—";
  return row.bottlenecks.join(", ");
}

/** Markdown tables derived directly from the forecast rows. */
export function renderCapacityForecastMarkdown(report: CapacityForecastReport): string {
  const lines: string[] = [];
  lines.push(
    `Generated from tested forecast output at \`${report.generatedAt}\` (period start \`${report.periodStart}\`, formula v${report.formulaVersion}). **Forecast is a planning estimate; actual billing-level usage remains unknown.**`,
  );
  lines.push("");
  lines.push(
    `Assumptions: ${report.assumptions.computeHoursPerProjectMonth} CU-h/project/month, ${report.assumptions.storageGbPerProject} GB/project storage, ${report.assumptions.storageGbPerAccount} GB/account shared storage, ${report.assumptions.minCu} CU fixed minimum, ${report.assumptions.fixedSuspendSeconds}s autosuspend tail, ${report.assumptions.reserveFraction * 100}% reserve (safe compute ${(report.assumptions.computeHoursPerProjectMonth * (1 - report.assumptions.reserveFraction)).toFixed(0)} CU-h/project; safe storage ${(report.assumptions.storageGbPerProject * (1 - report.assumptions.reserveFraction)).toFixed(2)} GB/project), base storage ${report.assumptions.baseStorageEstimateGb} GB/project (labelled estimate), ${report.assumptions.activityWindowHoursPerDay}h diurnal activity window, standby replication interval ${report.assumptions.standbyReplicationIntervalSeconds}s, cluster ${report.assumptions.clusterNodes} nodes (${report.assumptions.writerNodes} writer + ${report.assumptions.clusterNodes - report.assumptions.writerNodes} standby), 30-day month. ${report.assumptions.modelNote}`,
  );
  lines.push("");
  lines.push(
    "### Per-node forecast (one writer project carries the full workload; one standby replicates it)",
  );
  lines.push("");
  lines.push(
    "| DAU | Workload | Messages/month | Writer awake h/day | Standby awake h/day | Writer CU-h/month | Standby CU-h/month | Writer hard-cap day | Writer safe-budget day | Storage growth GB/month | Storage at 30d GB | Storage safe-budget day | Storage hard-cap day | Bottlenecks |",
  );
  lines.push(
    "| --: | -------- | -------------: | -----------------: | ------------------: | ----------------: | -----------------: | ------------------: | ---------------------: | ----------------------: | ----------------: | ---------------------: | -------------------: | ----------- |",
  );
  for (const row of report.rows) {
    lines.push(
      `| ${row.dau} | ${row.workload} | ${row.messagesPerMonth.toLocaleString("en-US")} | ${num(row.perNode.writer.activeHoursPerDay)} | ${num(row.perNode.standby.activeHoursPerDay)} | ${num(row.perNode.writer.computeCuHoursMonth)} | ${num(row.perNode.standby.computeCuHoursMonth)} | ${day(row.perNode.writer.hardCapExhaustionDay)} | ${day(row.perNode.writer.safeBudgetExhaustionDay)} | ${num(row.perNode.storage.growthGbMonth, 4)} | ${num(row.perNode.storage.at30DaysGb, 4)} | ${day(row.perNode.storage.safeBudgetExhaustionDay)} | ${day(row.perNode.storage.hardCapExhaustionDay)} | ${bottleneckLabel(row)} |`,
    );
  }
  lines.push("");
  lines.push(
    "### Aggregate cluster forecast (two project budgets; traffic split across writer nodes)",
  );
  lines.push("");
  lines.push(
    "| DAU | Workload | Writer nodes | Standby nodes | Cluster CU-h/month | Cluster hard-cap day | Cluster safe-budget day | Per-project storage growth GB/month | Per-project storage hard-cap day | Account storage growth GB/month | Account 20 GB hard-cap day |",
  );
  lines.push(
    "| --: | -------- | -----------: | ------------: | -----------------: | -------------------: | ----------------------: | ----------------------------------: | ------------------------------: | ------------------------------: | -------------------------: |",
  );
  for (const row of report.rows) {
    const c = row.cluster;
    lines.push(
      `| ${row.dau} | ${row.workload} | ${c.writerNodes} | ${c.standbyNodes} | ${num(c.computeCuHoursMonth)} | ${day(c.hardCapExhaustionDay)} | ${day(c.safeBudgetExhaustionDay)} | ${num(c.storage.perProjectGrowthGbMonth, 4)} | ${day(c.storage.perProjectHardCapExhaustionDay)} | ${num(c.storage.accountGrowthGbMonth, 4)} | ${day(c.storage.accountHardCapExhaustionDay)} |`,
    );
  }
  const heavy500 = report.rows.find((row) => row.dau === 500 && row.workload === "heavy");
  const heavy50 = report.rows.find((row) => row.dau === 50 && row.workload === "heavy");
  lines.push("");
  lines.push("### Generated highlights");
  lines.push("");
  if (heavy50) {
    lines.push(
      `- **50 DAU heavy, one writer project:** ${num(heavy50.perNode.writer.computeCuHoursMonth)} CU-h/month (hard-cap day ${day(heavy50.perNode.writer.hardCapExhaustionDay)}, safe-budget day ${day(heavy50.perNode.writer.safeBudgetExhaustionDay)}); standby adds ${num(heavy50.perNode.standby.computeCuHoursMonth)} CU-h/month on its own project; storage growth ${num(heavy50.perNode.storage.growthGbMonth, 4)} GB/month, storage hard-cap day ${day(heavy50.perNode.storage.hardCapExhaustionDay)}.`,
    );
  }
  if (heavy500) {
    lines.push(
      `- **500 DAU heavy, one writer project:** storage starts at ${heavy500.perNode.storage.baseStorageGb} GB (estimate) and grows ${num(heavy500.perNode.storage.growthGbMonth, 4)} GB/month to ${num(heavy500.perNode.storage.at30DaysGb, 4)} GB at day 30; 1 GB hard cap is reached on day **${day(heavy500.perNode.storage.hardCapExhaustionDay)}** (safe 0.75 GB threshold day ${day(heavy500.perNode.storage.safeBudgetExhaustionDay)}). Compute is ${num(heavy500.perNode.writer.computeCuHoursMonth)} CU-h/month: hard-cap day ${day(heavy500.perNode.writer.hardCapExhaustionDay)}, safe-budget day ${day(heavy500.perNode.writer.safeBudgetExhaustionDay)}; standby adds ${num(heavy500.perNode.standby.computeCuHoursMonth)} CU-h/month on a separate project budget.`,
    );
    lines.push(
      `- **500 DAU heavy, two-node cluster:** writer ${num(heavy500.cluster.writerComputeCuHoursMonth)} CU-h + standby ${num(heavy500.cluster.standbyComputeCuHoursMonth)} CU-h = ${num(heavy500.cluster.computeCuHoursMonth)} CU-h/month against ${heavy500.cluster.computeBudgetCuHoursMonth} CU-h total project budgets; cluster hard-cap day ${day(heavy500.cluster.hardCapExhaustionDay)}, safe-budget day ${day(heavy500.cluster.safeBudgetExhaustionDay)}. Each project hits its 1 GB limit at day ${day(heavy500.cluster.storage.perProjectHardCapExhaustionDay)}; the shared 20 GB account cap is not reached within 30 days.`,
    );
  }
  lines.push(
    "- **Quota scopes:** Neon compute/storage/transfer/branches are per project except the 20 GB account storage cap shared across projects; Supabase connections/messages are per project while egress (5 GB), storage (1 GB) and the 2-active-project cap are organization-wide; Ably limits are per app; Cloudflare Workers/DO and R2 are per account; LiveKit's 5,000 participant-minutes/month is one shared free allowance across all free projects of the user (2,500 call-minutes/month for 1:1 calls).",
  );
  return lines.join("\n");
}

export function replaceGeneratedCapacityBlock(markdown: string, block: string): string {
  const begin = "<!-- BEGIN GENERATED CAPACITY FORECAST -->";
  const end = "<!-- END GENERATED CAPACITY FORECAST -->";
  const start = markdown.indexOf(begin);
  const stop = markdown.indexOf(end);
  if (start < 0 || stop < 0 || stop < start) {
    throw new Error("capacity report markers not found");
  }
  return (
    markdown.slice(0, start + begin.length) + "\n" + block + "\n" + markdown.slice(stop)
  );
}
