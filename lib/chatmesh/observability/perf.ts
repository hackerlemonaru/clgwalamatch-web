/**
 * Lightweight in-process phase timing for cloud performance recovery.
 *
 * Separates authentication, placement lookup, SQL transaction, provider calls,
 * background dispatch and diagnostics probes. Bounded sample buffers prevent
 * unbounded memory growth in a long-lived fluid function instance. This is
 * observability only; it never changes response success or failure semantics.
 */
export type PerfPhaseStats = {
  count: number;
  errors: number;
  totalMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
};

type Accum = { count: number; errors: number; totalMs: number; samples: number[] };

const MAX_PHASES = 64;
const MAX_SAMPLES_PER_PHASE = 512;

const globalForPerf = globalThis as unknown as {
  __cwmPerf?: Map<string, Accum>;
};

function phases(): Map<string, Accum> {
  if (!globalForPerf.__cwmPerf) globalForPerf.__cwmPerf = new Map();
  return globalForPerf.__cwmPerf;
}

export function recordPerf(
  name: string,
  input: { ms: number; ok?: boolean; count?: number },
): void {
  const map = phases();
  let entry = map.get(name);
  if (!entry) {
    if (map.size >= MAX_PHASES) return;
    entry = { count: 0, errors: 0, totalMs: 0, samples: [] };
    map.set(name, entry);
  }
  const ms = Math.max(0, Number.isFinite(input.ms) ? input.ms : 0);
  const count = Math.max(1, input.count ?? 1);
  entry.count += count;
  entry.totalMs += ms;
  if (input.ok === false) entry.errors += count;
  if (entry.samples.length >= MAX_SAMPLES_PER_PHASE) {
    entry.samples.shift();
  }
  entry.samples.push(ms);
}

export async function withPerf<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    const result = await fn();
    recordPerf(name, { ms: performance.now() - started, ok: true });
    return result;
  } catch (error) {
    recordPerf(name, { ms: performance.now() - started, ok: false });
    throw error;
  }
}

export function withPerfSync<T>(name: string, fn: () => T): T {
  const started = performance.now();
  try {
    const result = fn();
    recordPerf(name, { ms: performance.now() - started, ok: true });
    return result;
  } catch (error) {
    recordPerf(name, { ms: performance.now() - started, ok: false });
    throw error;
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return round(sorted[index] ?? 0);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function summarize(entry: Accum): PerfPhaseStats {
  const sorted = [...entry.samples].sort((a, b) => a - b);
  return {
    count: entry.count,
    errors: entry.errors,
    totalMs: round(entry.totalMs),
    avgMs: entry.count > 0 ? round(entry.totalMs / entry.count) : 0,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: percentile(sorted, 100),
  };
}

export function perfSnapshot(reset = false): {
  capturedAt: string;
  phases: Record<string, PerfPhaseStats>;
} {
  const out: Record<string, PerfPhaseStats> = {};
  for (const [name, entry] of phases()) out[name] = summarize(entry);
  if (reset) phases().clear();
  return { capturedAt: new Date().toISOString(), phases: out };
}

export function resetPerf(): void {
  phases().clear();
}
