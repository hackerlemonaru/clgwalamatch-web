/**
 * Bounded success-path metrics for active realtime providers. Counts actual
 * publish attempts, successful deliveries, failures and latency per provider
 * in process-local memory (never unbounded, never secret-bearing).
 */
type ProviderMetric = {
  attempts: number;
  successes: number;
  failures: number;
  totalLatencyMs: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
};

const MAX_PROVIDERS = 100;
const globalForMetrics = globalThis as unknown as {
  __cwmProviderMetrics?: Map<string, ProviderMetric>;
};

function store(): Map<string, ProviderMetric> {
  if (!globalForMetrics.__cwmProviderMetrics) {
    globalForMetrics.__cwmProviderMetrics = new Map();
  }
  return globalForMetrics.__cwmProviderMetrics;
}

export function recordProviderDelivery(
  providerName: string,
  result: { ok: boolean; latencyMs?: number; error?: string },
): void {
  const metrics = store();
  let entry = metrics.get(providerName);
  if (!entry) {
    while (metrics.size >= MAX_PROVIDERS) {
      const oldest = metrics.keys().next().value;
      if (oldest === undefined) break;
      metrics.delete(oldest);
    }
    entry = {
      attempts: 0,
      successes: 0,
      failures: 0,
      totalLatencyMs: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null,
    };
    metrics.set(providerName, entry);
  }
  entry.attempts += 1;
  entry.totalLatencyMs += Math.max(0, Math.round(result.latencyMs ?? 0));
  if (result.ok) {
    entry.successes += 1;
    entry.lastSuccessAt = new Date().toISOString();
  } else {
    entry.failures += 1;
    entry.lastFailureAt = new Date().toISOString();
    entry.lastError = result.error?.slice(0, 180) ?? "unknown";
  }
}

export function snapshotProviderMetrics(): Record<
  string,
  ProviderMetric & { successRate: number | null; averageLatencyMs: number }
> {
  const out: Record<
    string,
    ProviderMetric & { successRate: number | null; averageLatencyMs: number }
  > = {};
  for (const [name, entry] of store()) {
    out[name] = {
      ...entry,
      successRate: entry.attempts > 0 ? entry.successes / entry.attempts : null,
      averageLatencyMs:
        entry.attempts > 0 ? Math.round(entry.totalLatencyMs / entry.attempts) : 0,
    };
  }
  return out;
}

export function resetProviderMetrics(): void {
  store().clear();
}
