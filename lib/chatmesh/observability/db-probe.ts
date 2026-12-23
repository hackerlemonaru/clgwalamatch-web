/**
 * Separate database path measurements for cold/warm connections, pool acquire,
 * SQL execution and lock wait. Runs only from an authenticated diagnostics
 * task/probe, never from a timer or readiness heartbeat.
 */
import postgres from "postgres";
import { getSqlClient } from "@/lib/db";
import { snapshotDbMetrics } from "@/lib/db/metrics";
import { withPerf, recordPerf } from "./perf";

export type DbProbeResult = {
  ok: boolean;
  error?: string;
  cold: {
    connectAuthQueryMs: number | null;
    serverAddr: string | null;
    serverVersion: string | null;
    error?: string;
  };
  warm: {
    poolAcquireColdMs: number | null;
    sqlExecColdMs: number | null;
    poolAcquireWarmMs: number | null;
    sqlExecWarmMs: number | null;
    serverAddr: string | null;
  };
  lockWait: {
    probeHeldMs: number | null;
    timedOutAsExpected: boolean;
    error?: string;
  };
  queryMetrics: ReturnType<typeof snapshotDbMetrics>;
};

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export async function runDbProbe(): Promise<DbProbeResult> {
  const url = process.env.DATABASE_URL;
  const result: DbProbeResult = {
    ok: false,
    cold: { connectAuthQueryMs: null, serverAddr: null, serverVersion: null },
    warm: {
      poolAcquireColdMs: null,
      sqlExecColdMs: null,
      poolAcquireWarmMs: null,
      sqlExecWarmMs: null,
      serverAddr: null,
    },
    lockWait: { probeHeldMs: null, timedOutAsExpected: false },
    queryMetrics: snapshotDbMetrics(),
  };
  if (!url) {
    result.error = "DATABASE_URL missing";
    return result;
  }

  // 1. Cold connection: fresh socket, TLS/auth, type metadata skipped and one
  // query. This is the cold-path sample; it does not keep a connection alive.
  const coldStarted = performance.now();
  const coldSql = postgres(url, {
    max: 1,
    connect_timeout: 15,
    idle_timeout: 1,
    prepare: false,
    fetch_types: false,
  });
  try {
    const rows = await coldSql<{ addr: string | null; version: string }[]>`
      select coalesce(inet_server_addr()::text, 'local') as addr,
             current_setting('server_version') as version
    `;
    result.cold.connectAuthQueryMs = round(performance.now() - coldStarted);
    result.cold.serverAddr = rows[0]?.addr ?? null;
    result.cold.serverVersion = rows[0]?.version ?? null;
    recordPerf("db_cold_connect_auth_query", {
      ms: result.cold.connectAuthQueryMs,
      ok: true,
    });
  } catch (error) {
    result.cold.error = error instanceof Error ? error.message.slice(0, 160) : "unknown";
    recordPerf("db_cold_connect_auth_query", {
      ms: performance.now() - coldStarted,
      ok: false,
    });
  } finally {
    await coldSql.end({ timeout: 2 }).catch(() => undefined);
  }

  // 2. Warm pool: acquire a reserved connection twice to separate pool wait
  // from SQL execution. The reused client is the application pool.
  const sql = getSqlClient();
  try {
    const acquire1Started = performance.now();
    const reserved1 = await withPerf("db_pool_acquire_cold", () => sql.reserve());
    result.warm.poolAcquireColdMs = round(performance.now() - acquire1Started);
    try {
      const query1Started = performance.now();
      const rows = await withPerf(
        "db_sql_exec_cold",
        () =>
          reserved1<{ addr: string | null }[]>`
          select coalesce(inet_server_addr()::text, 'local') as addr
        `,
      );
      result.warm.sqlExecColdMs = round(performance.now() - query1Started);
      result.warm.serverAddr = rows[0]?.addr ?? null;
    } finally {
      reserved1.release();
    }

    const acquire2Started = performance.now();
    const reserved2 = await withPerf("db_pool_acquire_warm", () => sql.reserve());
    result.warm.poolAcquireWarmMs = round(performance.now() - acquire2Started);
    try {
      const query2Started = performance.now();
      await withPerf("db_sql_exec_warm", () => reserved2`select 1`);
      result.warm.sqlExecWarmMs = round(performance.now() - query2Started);
    } finally {
      reserved2.release();
    }
  } catch (error) {
    result.error =
      error instanceof Error ? error.message.slice(0, 180) : "warm probe failed";
  }

  // 3. Lock wait probe: hold a transaction advisory lock on one pool session
  // and let a separate short-lived session wait with a bounded lock_timeout.
  // The second session is independent because the application pool may have
  // max=1 on serverless; reserving twice from it would wait forever.
  try {
    const a = await sql.reserve();
    const b = postgres(url, {
      max: 1,
      connect_timeout: 8,
      idle_timeout: 5,
      prepare: false,
      fetch_types: false,
    });
    let held = false;
    try {
      await a.unsafe("begin");
      await a.unsafe("select pg_advisory_xact_lock(918273645)");
      held = true;
      await b.unsafe("begin");
      await b.unsafe("set local lock_timeout = '150ms'");
      const started = performance.now();
      try {
        await b.unsafe("select pg_advisory_xact_lock(918273645)");
        result.lockWait.probeHeldMs = round(performance.now() - started);
      } catch (error) {
        result.lockWait.probeHeldMs = round(performance.now() - started);
        const message = error instanceof Error ? error.message : String(error);
        result.lockWait.timedOutAsExpected = /lock timeout|55P03/i.test(message);
        if (!result.lockWait.timedOutAsExpected)
          result.lockWait.error = message.slice(0, 120);
      } finally {
        await b.unsafe("rollback").catch(() => undefined);
      }
    } finally {
      if (held) await a.unsafe("rollback").catch(() => undefined);
      a.release();
      await b.end({ timeout: 2 }).catch(() => undefined);
    }
    recordPerf("db_lock_wait_probe", {
      ms: result.lockWait.probeHeldMs ?? 0,
      ok: result.lockWait.timedOutAsExpected,
    });
  } catch (error) {
    result.lockWait.error =
      error instanceof Error ? error.message.slice(0, 160) : "lock probe failed";
  }

  result.queryMetrics = snapshotDbMetrics();
  result.ok = Boolean(
    result.cold.connectAuthQueryMs !== null && result.warm.sqlExecWarmMs !== null,
  );
  return result;
}
