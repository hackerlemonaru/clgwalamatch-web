import { AsyncLocalStorage } from "node:async_hooks";

/**
 * DB layout metrics: counts and time spent in PostgreSQL queries per feature.
 * Used for contactless wake-up instrumentation (Task 5) and by scripts to
 * measure query amplification (B62).
 */
type Meter = {
  queries: number;
  durationMs: number;
  byFeature: Map<string, { queries: number; durationMs: number }>;
};
const globalForMetrics = globalThis as unknown as {
  __cwmDbMetrics?: Meter;
  __cwmDbFeature?: AsyncLocalStorage<string>;
};
function meter(): Meter {
  if (!globalForMetrics.__cwmDbMetrics) {
    globalForMetrics.__cwmDbMetrics = { queries: 0, durationMs: 0, byFeature: new Map() };
  }
  return globalForMetrics.__cwmDbMetrics;
}
function featureStore(): AsyncLocalStorage<string> {
  if (!globalForMetrics.__cwmDbFeature) {
    globalForMetrics.__cwmDbFeature = new AsyncLocalStorage<string>();
  }
  return globalForMetrics.__cwmDbFeature;
}

export function withDbFeature<T>(feature: string, fn: () => T): T {
  return featureStore().run(feature, fn);
}

export function currentDbFeature(): string {
  return featureStore().getStore() ?? "untagged";
}

export function recordDbQuery(durationMs = 0): void {
  const m = meter();
  m.queries += 1;
  m.durationMs += durationMs;
  const feature = currentDbFeature();
  const entry = m.byFeature.get(feature) ?? { queries: 0, durationMs: 0 };
  entry.queries += 1;
  entry.durationMs += durationMs;
  m.byFeature.set(feature, entry);
}

export function snapshotDbMetrics(): {
  queries: number;
  durationMs: number;
  byFeature: Record<string, { queries: number; durationMs: number }>;
} {
  const m = meter();
  return {
    queries: m.queries,
    durationMs: Math.round(m.durationMs * 100) / 100,
    byFeature: Object.fromEntries(
      [...m.byFeature.entries()].map(([key, value]) => [
        key,
        { queries: value.queries, durationMs: Math.round(value.durationMs * 100) / 100 },
      ]),
    ),
  };
}

export function resetDbMetrics(): void {
  const m = meter();
  m.queries = 0;
  m.durationMs = 0;
  m.byFeature.clear();
}
