/**
 * Process-local DatabaseMesh lifecycle counters. Bounded, non-sensitive
 * counters only: no URLs, credentials or query text are recorded here.
 */
type MeshRuntimeCounters = {
  registryRefreshes: number;
  registryRefreshFailures: number;
  registryRefreshReused: number;
  adaptersCreated: number;
  adaptersReused: number;
  adaptersRetired: number;
  lastRefreshAt: number | null;
  lastRefreshDurationMs: number | null;
  lastRefreshChanged: boolean | null;
};

const globalForMeshStats = globalThis as unknown as {
  __cwmMeshRuntimeCounters?: MeshRuntimeCounters;
};

function counters(): MeshRuntimeCounters {
  if (!globalForMeshStats.__cwmMeshRuntimeCounters) {
    globalForMeshStats.__cwmMeshRuntimeCounters = {
      registryRefreshes: 0,
      registryRefreshFailures: 0,
      registryRefreshReused: 0,
      adaptersCreated: 0,
      adaptersReused: 0,
      adaptersRetired: 0,
      lastRefreshAt: null,
      lastRefreshDurationMs: null,
      lastRefreshChanged: null,
    };
  }
  return globalForMeshStats.__cwmMeshRuntimeCounters;
}

export function recordAdapterCreated(): void {
  counters().adaptersCreated += 1;
}

export function recordAdapterReused(): void {
  counters().adaptersReused += 1;
}

export function recordAdapterRetired(): void {
  counters().adaptersRetired += 1;
}

export function recordRegistryRefresh(input: {
  durationMs: number;
  changed: boolean;
  failed?: boolean;
}): void {
  const c = counters();
  c.registryRefreshes += 1;
  c.lastRefreshAt = Date.now();
  c.lastRefreshDurationMs = Math.round(input.durationMs * 100) / 100;
  c.lastRefreshChanged = input.changed;
  if (input.failed) c.registryRefreshFailures += 1;
  else if (!input.changed) c.registryRefreshReused += 1;
}

export function snapshotMeshRuntimeMetrics(): MeshRuntimeCounters {
  return { ...counters() };
}

export function resetMeshRuntimeMetrics(): void {
  globalForMeshStats.__cwmMeshRuntimeCounters = undefined;
}
