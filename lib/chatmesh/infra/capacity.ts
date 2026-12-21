/**
 * Zero-cost capacity model. These are planning estimates, not provider
 * guarantees. Workload assumptions are deliberately explicit so they can be
 * replaced with measured values after load testing or production soak.
 */
export type CapacityAssumptions = {
  messagesPerDauDay: number;
  realtimeEventsPerMessage: number;
  concurrentShareOfDau: number;
  dbBytesPerMessage: number;
  backupCompressionRatio: number;
  cloudflareRequestsPerDauDay: number;
  laptopBaseMiB: number;
  laptopMiBPerThousandConnections: number;
};

export const DEFAULT_CAPACITY_ASSUMPTIONS: CapacityAssumptions = {
  messagesPerDauDay: 20,
  realtimeEventsPerMessage: 3,
  concurrentShareOfDau: 0.2,
  dbBytesPerMessage: 1024,
  backupCompressionRatio: 0.35,
  cloudflareRequestsPerDauDay: 2,
  laptopBaseMiB: 180,
  laptopMiBPerThousandConnections: 55,
};

export type DatabaseActiveWindow = {
  /** Stable database node identifier. Each window is independent. */
  nodeId: string;
  /** Role in the mesh; standby replicas can still have their own active window. */
  role?: "writer" | "standby" | "shared";
  activeCu: number;
  activeHoursPerDay: number;
  computeHoursPerProjectMonth?: number;
};

export type DatabaseComputeForecast = {
  nodeId: string;
  role: string;
  activeCu: number;
  activeHoursPerDay: number;
  computeHoursPerMonth: number;
  budgetHoursPerMonth: number;
  utilization: number;
  exhaustionDay: number | null;
};

export type CapacityLimits = {
  neonProjects: number;
  neonComputeHoursPerProjectMonth: number;
  neonStorageGbPerProject: number;
  ablyMessageLimitMonth: number;
  ablyConnectionLimitPerApp: number;
  ablyApps: number;
  supabaseMessageLimitMonth: number;
  supabaseConnectionLimit: number;
  supabaseStorageGb: number;
  r2StorageGb: number;
  cloudflareWorkerRequestsDay: number;
  laptopRamMiB: number;
  laptopMaxConnections: number;
  averageActiveCu: number;
  averageDbActiveHoursPerDay: number;
  /**
   * Independent active windows per database. When omitted, each Neon project
   * gets its own copy of averageActiveCu * averageDbActiveHoursPerDay (they
   * are NOT merged into one shared activity window).
   */
  databaseWindows?: DatabaseActiveWindow[];
};

export const DEFAULT_CAPACITY_LIMITS: CapacityLimits = {
  neonProjects: 2,
  neonComputeHoursPerProjectMonth: 100,
  neonStorageGbPerProject: 0.5,
  ablyMessageLimitMonth: 6_000_000,
  ablyConnectionLimitPerApp: 200,
  ablyApps: 2,
  supabaseMessageLimitMonth: 2_000_000,
  supabaseConnectionLimit: 200,
  supabaseStorageGb: 0.5,
  r2StorageGb: 10,
  cloudflareWorkerRequestsDay: 100_000,
  laptopRamMiB: 3363,
  laptopMaxConnections: 750,
  averageActiveCu: 0.25,
  averageDbActiveHoursPerDay: 14,
};

export type CapacityScenario = {
  dau: number;
  messagesPerMonth: number;
  realtimeMessagesPerMonth: number;
  realtimeConnectionCapacity: number;
  peakConcurrent: number;
  dbStorageGbMonth: number;
  monthsUntilDbStorageFull: number;
  neonComputeHoursPerMonth: number;
  computeExhaustionDay: number | null;
  /** Sum of each independent database window, not a shared active window. */
  databaseCompute: DatabaseComputeForecast[];
  /** Day (1-30) to migrate proactively at 80% projected compute use, or null. */
  proactiveMigrationDay: number | null;
  cloudflareRequestsPerDay: number;
  backupStorageGb: number;
  laptopRamMiB: number;
  bottlenecks: string[];
};

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function estimateCapacityScenario(
  dau: number,
  assumptions: CapacityAssumptions = DEFAULT_CAPACITY_ASSUMPTIONS,
  limits: CapacityLimits = DEFAULT_CAPACITY_LIMITS,
): CapacityScenario {
  const messagesPerDay = dau * assumptions.messagesPerDauDay;
  const messagesPerMonth = messagesPerDay * 30;
  const realtimeMessagesPerMonth =
    messagesPerMonth * assumptions.realtimeEventsPerMessage;
  const peakConcurrent = Math.ceil(dau * assumptions.concurrentShareOfDau);
  const realtimeConnectionCapacity =
    limits.ablyApps * limits.ablyConnectionLimitPerApp +
    limits.supabaseConnectionLimit +
    limits.laptopMaxConnections;

  const dbBytesPerMonth = messagesPerMonth * assumptions.dbBytesPerMessage;
  const dbStorageGbMonth = dbBytesPerMonth / 1024 ** 3;
  const totalDbStorageGb = limits.neonProjects * limits.neonStorageGbPerProject;
  const monthsUntilDbStorageFull =
    dbStorageGbMonth > 0 ? totalDbStorageGb / dbStorageGbMonth : Number.POSITIVE_INFINITY;

  const realtimeMessageLimit =
    limits.ablyApps * limits.ablyMessageLimitMonth + limits.supabaseMessageLimitMonth;

  // Model each database's active window independently. Two continuously active
  // databases consume two full compute-hour budgets even when each has the
  // same CU size; a standby that serves failover reads is still billable.
  const windows: DatabaseActiveWindow[] =
    limits.databaseWindows && limits.databaseWindows.length > 0
      ? limits.databaseWindows
      : Array.from({ length: Math.max(1, limits.neonProjects) }, (_, index) => ({
          nodeId: `neon-project-${index + 1}`,
          role: index === 0 ? ("writer" as const) : ("standby" as const),
          activeCu: limits.averageActiveCu,
          activeHoursPerDay: limits.averageDbActiveHoursPerDay,
        }));
  const databaseCompute: DatabaseComputeForecast[] = windows.map((w) => {
    const budgetHoursPerMonth =
      w.computeHoursPerProjectMonth ?? limits.neonComputeHoursPerProjectMonth;
    const computeHoursPerMonth = w.activeCu * w.activeHoursPerDay * 30;
    return {
      nodeId: w.nodeId,
      role: w.role ?? "shared",
      activeCu: w.activeCu,
      activeHoursPerDay: w.activeHoursPerDay,
      computeHoursPerMonth: round(computeHoursPerMonth, 2),
      budgetHoursPerMonth,
      utilization: round(
        budgetHoursPerMonth > 0 ? computeHoursPerMonth / budgetHoursPerMonth : 0,
        3,
      ),
      exhaustionDay:
        computeHoursPerMonth > 0
          ? Math.max(
              0,
              Math.min(30, Math.floor((budgetHoursPerMonth / computeHoursPerMonth) * 30)),
            )
          : null,
    };
  });
  const neonComputeHoursPerMonth = databaseCompute.reduce(
    (sum, row) => sum + row.computeHoursPerMonth,
    0,
  );
  const exhaustionDays = databaseCompute
    .map((row) => row.exhaustionDay)
    .filter((day): day is number => day !== null);
  const computeExhaustionDay =
    exhaustionDays.length > 0 ? Math.min(...exhaustionDays) : null;
  const proactiveDays = databaseCompute
    .filter((row) => row.computeHoursPerMonth > 0)
    .map((row) => {
      // Day when projected utilization crosses 80% of this database's budget.
      const safeHours = row.budgetHoursPerMonth * 0.8;
      return Math.max(
        0,
        Math.min(30, Math.floor((safeHours / row.computeHoursPerMonth) * 30)),
      );
    });
  const proactiveMigrationDay =
    proactiveDays.length > 0 ? Math.min(...proactiveDays) : null;

  const cloudflareRequestsPerDay = dau * assumptions.cloudflareRequestsPerDauDay;
  const backupStorageGb = dbStorageGbMonth * 3 * assumptions.backupCompressionRatio * 3;
  const laptopRamMiB =
    assumptions.laptopBaseMiB +
    (peakConcurrent / 1000) * assumptions.laptopMiBPerThousandConnections;

  const bottlenecks: string[] = [];
  if (realtimeMessagesPerMonth > realtimeMessageLimit) {
    bottlenecks.push("realtime_message_quota");
  }
  if (peakConcurrent > realtimeConnectionCapacity) {
    bottlenecks.push("realtime_concurrent_connections");
  }
  if (peakConcurrent > limits.ablyApps * limits.ablyConnectionLimitPerApp) {
    bottlenecks.push("ably_per_app_connection_limit");
  }
  if (dbStorageGbMonth * 12 > totalDbStorageGb) {
    bottlenecks.push("neon_storage_growth");
  }
  if (computeExhaustionDay !== null && computeExhaustionDay < 30) {
    bottlenecks.push("neon_compute_hours");
  }
  if (cloudflareRequestsPerDay > limits.cloudflareWorkerRequestsDay) {
    bottlenecks.push("cloudflare_worker_requests");
  }
  if (backupStorageGb > limits.r2StorageGb) {
    bottlenecks.push("r2_backup_storage");
  }
  if (laptopRamMiB > limits.laptopRamMiB * 0.8) {
    bottlenecks.push("laptop_memory");
  }

  return {
    dau,
    messagesPerMonth,
    realtimeMessagesPerMonth,
    realtimeConnectionCapacity,
    peakConcurrent,
    dbStorageGbMonth: round(dbStorageGbMonth, 4),
    monthsUntilDbStorageFull: round(monthsUntilDbStorageFull, 1),
    neonComputeHoursPerMonth: round(neonComputeHoursPerMonth, 1),
    computeExhaustionDay,
    databaseCompute,
    proactiveMigrationDay,
    cloudflareRequestsPerDay,
    backupStorageGb: round(backupStorageGb, 3),
    laptopRamMiB: round(laptopRamMiB, 1),
    bottlenecks,
  };
}

export function capacityPlan(
  assumptions: CapacityAssumptions = DEFAULT_CAPACITY_ASSUMPTIONS,
  limits: CapacityLimits = DEFAULT_CAPACITY_LIMITS,
): CapacityScenario[] {
  return [100, 250, 500, 1000].map((dau) =>
    estimateCapacityScenario(dau, assumptions, limits),
  );
}
