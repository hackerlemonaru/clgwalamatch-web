import type { NodeState } from "@/lib/chatmesh/quota/engine";

/**
 * NOVA adaptive-memory controller contract.
 *
 * The laptop controller writes /run/nova-memory/status.json roughly every 60s.
 * This module validates that payload and converts it (plus network/gateway
 * health) into a ChatMesh node recommendation. ChatMesh never edits the
 * controller; it only consumes its published flags.
 */

export type NovaStatus = {
  timestamp: number;
  mode: "normal" | "warning" | "high" | "critical";
  metrics: {
    availableMiB: number;
    totalMiB: number;
    swapUsedMiB: number;
    memoryPsi: number;
    ioPsi: number;
    cpuPsi: number;
  };
  deferOptionalJobs: boolean;
  reduceNewWorkloads: boolean;
  actions: Record<string, unknown>;
  lastReclaim: number;
  lastWriteback: number;
};

export type ObservedNodeState = "healthy" | "warning" | "draining";

export type NovaHealthInput = {
  availableMiB: number;
  totalMiB: number;
  swapUsedMiB: number;
  memoryPsi: number;
  ioPsi: number;
  cpuPsi: number;
  deferOptionalJobs: boolean;
  reduceNewWorkloads: boolean;
  latencyMs: number | null;
  gatewayReachable: boolean;
  smartHealth?: string | null;
};

export const NOVA_LIMITS = {
  drainAvailableMiB: 350,
  warningAvailableMiB: 1000,
  recoverAvailableMiB: 1100,
  drainMemoryPsi: 25,
  warningMemoryPsi: 10,
  recoverMemoryPsi: 5,
  warningIoPsi: 20,
  recoverIoPsi: 15,
  warningCpuPsi: 40,
  recoverCpuPsi: 25,
  warningLatencyMs: 400,
  recoverLatencyMs: 300,
  minimumStableSamples: 2,
  recoverStableSamples: 3,
  minimumStabilitySpanMs: 20_000,
} as const;

function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Parses the controller status file. Returns null for malformed input. */
export function parseNovaStatus(raw: unknown): NovaStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const metrics = record(root.metrics);
  if (
    typeof metrics.available_mib !== "number" ||
    typeof metrics.total_mib !== "number"
  ) {
    return null;
  }
  if (metrics.total_mib <= 0 || metrics.available_mib < 0) return null;
  const mode = text(root.mode, "normal");
  if (!["normal", "warning", "high", "critical"].includes(mode)) return null;
  const timestamp = finite(root.timestamp, 0);
  if (timestamp <= 0) return null;
  return {
    timestamp,
    mode: mode as NovaStatus["mode"],
    metrics: {
      availableMiB: finite(metrics.available_mib),
      totalMiB: finite(metrics.total_mib),
      swapUsedMiB: finite(metrics.swap_used_mib),
      memoryPsi: finite(metrics.memory_psi),
      ioPsi: finite(metrics.io_psi),
      cpuPsi: finite(metrics.cpu_psi),
    },
    deferOptionalJobs: root.defer_optional_jobs === true,
    reduceNewWorkloads: root.reduce_new_workloads === true,
    actions: record(root.actions),
    lastReclaim: finite(root.last_reclaim),
    lastWriteback: finite(root.last_writeback),
  };
}

/**
 * Raw placement recommendation for one telemetry sample. The caller applies
 * hysteresis before changing the registry state.
 */
export function desiredNodeState(sample: NovaHealthInput): {
  state: ObservedNodeState;
  reason: string;
} {
  if (!sample.gatewayReachable) {
    return { state: "draining", reason: "gateway_unreachable" };
  }
  if (sample.smartHealth && sample.smartHealth.toUpperCase() === "FAILED") {
    return { state: "draining", reason: "disk_health_failed" };
  }
  if (sample.reduceNewWorkloads) {
    return { state: "draining", reason: "nova_reduce_new_workloads" };
  }
  if (sample.availableMiB < NOVA_LIMITS.drainAvailableMiB) {
    return { state: "draining", reason: "low_available_memory" };
  }
  if (sample.memoryPsi >= NOVA_LIMITS.drainMemoryPsi) {
    return { state: "draining", reason: "memory_pressure_critical" };
  }
  if (sample.deferOptionalJobs) {
    return { state: "warning", reason: "nova_defer_optional_jobs" };
  }
  if (sample.availableMiB < NOVA_LIMITS.warningAvailableMiB) {
    return { state: "warning", reason: "memory_warning_threshold" };
  }
  if (sample.memoryPsi >= NOVA_LIMITS.warningMemoryPsi) {
    return { state: "warning", reason: "memory_pressure_warning" };
  }
  if (sample.ioPsi >= NOVA_LIMITS.warningIoPsi) {
    return { state: "warning", reason: "io_pressure_warning" };
  }
  if (sample.cpuPsi >= NOVA_LIMITS.warningCpuPsi) {
    return { state: "warning", reason: "cpu_pressure_warning" };
  }
  if (sample.latencyMs === null || sample.latencyMs > NOVA_LIMITS.warningLatencyMs) {
    return { state: "warning", reason: "network_latency_high" };
  }
  return { state: "healthy", reason: "within_thresholds" };
}

export type StateHistoryEntry = { state: string; capturedAt: Date | string };

const AUTO_STATES = new Set(["healthy", "warning", "draining"]);

/**
 * Decides whether the registry node should change state. Requires several
 * consecutive agreeing samples so a single spike or recovery sample cannot make
 * routing oscillate. Recovery from `draining` requires an extra stable sample.
 * Operator-owned states (new/verifying/read_only/quarantined/retired) are never
 * changed by telemetry.
 */
export function shouldApplyState(input: {
  current: NodeState;
  desired: ObservedNodeState;
  /** Newest first, including the sample just recorded. */
  recent: StateHistoryEntry[];
  now: Date;
}): { apply: boolean; to?: ObservedNodeState; reason: string } {
  const { current, desired, now } = input;
  if (!AUTO_STATES.has(current)) {
    return { apply: false, reason: "operator_owned_state" };
  }
  if (desired === current) {
    return { apply: false, reason: "already_in_state" };
  }
  if (current === "draining" && desired === "warning") {
    return { apply: false, reason: "draining_requires_full_recovery" };
  }
  const recent = [...input.recent]
    .map((entry) => ({
      state: entry.state,
      at:
        entry.capturedAt instanceof Date ? entry.capturedAt : new Date(entry.capturedAt),
    }))
    .filter((entry) => Number.isFinite(entry.at.getTime()))
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  let streak = 0;
  let oldest = now;
  for (const entry of recent) {
    if (entry.state !== desired) break;
    streak += 1;
    oldest = entry.at;
  }
  if (streak === 0) {
    return { apply: false, reason: "no_matching_sample" };
  }
  const needed =
    current === "draining"
      ? NOVA_LIMITS.recoverStableSamples
      : NOVA_LIMITS.minimumStableSamples;
  if (streak < needed) {
    return { apply: false, reason: "stability_samples_not_met" };
  }
  if (now.getTime() - oldest.getTime() < NOVA_LIMITS.minimumStabilitySpanMs) {
    return { apply: false, reason: "stability_window_not_met" };
  }
  return { apply: true, to: desired, reason: `stable_${desired}_samples` };
}
