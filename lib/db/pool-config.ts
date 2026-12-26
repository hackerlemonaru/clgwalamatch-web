/**
 * Postgres pool settings derived from the environment.
 *
 * Serverless fan-out multiplies connections: the default cap is intentionally
 * conservative (2 per node per instance) and every socket has a statement
 * timeout so a stuck query cannot hold a connection for the whole invocation.
 * Increase only after measured connection and latency results.
 */
export type PoolSettings = {
  max: number;
  idleTimeoutSeconds: number;
  maxLifetimeSeconds: number;
  connectTimeoutSeconds: number;
  statementTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
};

type EnvLike = Record<string, string | undefined>;

function intEnv(
  env: EnvLike,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function poolSettings(env: EnvLike = process.env): PoolSettings {
  return {
    max: intEnv(env, "DATABASE_POOL_MAX", 2, 1, 10),
    // Short idle timeout bounds stale sockets held across Fluid Compute pauses;
    // postgres.js reconnects on the next query when a socket is gone.
    idleTimeoutSeconds: intEnv(env, "DATABASE_POOL_IDLE_SECONDS", 60, 10, 600),
    maxLifetimeSeconds: intEnv(env, "DATABASE_POOL_LIFETIME_SECONDS", 1800, 60, 3600),
    connectTimeoutSeconds: intEnv(env, "DATABASE_CONNECT_TIMEOUT_SECONDS", 15, 2, 60),
    statementTimeoutMs: intEnv(
      env,
      "DATABASE_STATEMENT_TIMEOUT_MS",
      15_000,
      1000,
      120_000,
    ),
    idleInTransactionTimeoutMs: intEnv(
      env,
      "DATABASE_IDLE_TX_TIMEOUT_MS",
      30_000,
      1000,
      300_000,
    ),
  };
}
