/**
 * Process-local database activity marker.
 *
 * Readiness must not keep a free-tier database awake with `SELECT 1` probes.
 * The postgres.js debug hook records when this process last attempted a real
 * query; `/api/readyz` reports readiness from that marker (or an explicit
 * `?probe=1` check by an operator).
 */
type Activity = { lastAttemptAt: number; lastProbeOkAt: number | null };
const globalForHealth = globalThis as unknown as { __cwmDbActivity?: Activity };

function state(): Activity {
  if (!globalForHealth.__cwmDbActivity) {
    globalForHealth.__cwmDbActivity = { lastAttemptAt: 0, lastProbeOkAt: null };
  }
  return globalForHealth.__cwmDbActivity;
}

export function markDbAttempt(at: number = Date.now()): void {
  state().lastAttemptAt = at;
}

export function markDbProbeOk(at: number = Date.now()): void {
  state().lastProbeOkAt = at;
  state().lastAttemptAt = at;
}

export function dbActivitySnapshot(): {
  lastAttemptAt: number;
  lastProbeOkAt: number | null;
} {
  const s = state();
  return { lastAttemptAt: s.lastAttemptAt, lastProbeOkAt: s.lastProbeOkAt };
}
