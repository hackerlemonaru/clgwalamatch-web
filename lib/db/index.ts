import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { markDbAttempt } from "./health";
import { recordDbQuery } from "./metrics";
import { poolSettings } from "./pool-config";
import { controlRuntimeDatabaseUrl } from "@/lib/chatmesh/dbmesh/connection-url";
import {
  instrumentPostgresClient,
  traceQueryDispatched,
} from "@/lib/chatmesh/observability/request-trace";
import * as schema from "./schema";

/**
 * Lazy DB client.
 *
 * Nothing connects at import time, so `next build` succeeds without a database
 * and a missing DATABASE_URL fails loudly on the first real query instead.
 * Swapping Postgres hosts changes DATABASE_URL only.
 */
const globalForDb = globalThis as unknown as {
  __cwmSql?: ReturnType<typeof postgres>;
  __cwmDb?: ReturnType<typeof createDb>;
};

function createDb() {
  // Runtime reads DATABASE_POOL_URL when set and valid; migrations, backups and
  // session-dependent scripts keep using the direct DATABASE_URL.
  const url = controlRuntimeDatabaseUrl(process.env);
  if (!url) {
    throw new Error(
      "DATABASE_URL (or DATABASE_POOL_URL) is not set. Copy .env.example to .env.local (or run docker compose up) and try again.",
    );
  }

  const pool = poolSettings();
  const sql = instrumentPostgresClient(
    postgres(url, {
      // Small pool (default 5, env-tunable): serverless fan-out multiplies
      // connections, and a ₹0 managed plan does not want ten sockets per
      // instance. Statement and idle-in-transaction timeouts bound stuck work.
      max: pool.max,
      /**
       * Keep sockets warm. A Neon pooler handshake from India to ap-southeast-1
       * measured 1.5s here, versus 150ms for a warm query — so an idle socket is
       * far cheaper than a fresh one. 4 minutes sits just under Neon's own idle
       * cutoff, so we never hand back a connection the pooler already dropped.
       */
      idle_timeout: pool.idleTimeoutSeconds,
      connect_timeout: pool.connectTimeoutSeconds,
      max_lifetime: pool.maxLifetimeSeconds,
      connection: {
        application_name: "chatmesh-control",
        statement_timeout: pool.statementTimeoutMs,
        idle_in_transaction_session_timeout: pool.idleInTransactionTimeoutMs,
      },
      /**
       * Skip the type-introspection round trip postgres.js fires on every new
       * connection (110ms each from here). Safe because no query returns a bare
       * `text[]` — every list column is jsonb and every aggregate is `json_agg`,
       * which is parsed regardless of this flag.
       */
      fetch_types: false,
      // Neon/Supabase/pg all work over this single client.
      prepare: false,
      /**
       * Record real query attempts for readiness checks. Readiness reads this
       * marker instead of issuing its own `SELECT 1`, so a health checker never
       * wakes a scale-to-zero database by itself.
       */
      debug: (_connectionId, queryText) => {
        markDbAttempt();
        recordDbQuery();
        if (typeof queryText === "string") traceQueryDispatched(queryText);
      },
    }),
  );

  globalForDb.__cwmSql = sql;
  return drizzle(sql, { schema, casing: "snake_case" });
}

export type Database = ReturnType<typeof createDb>;

export function getDb(): Database {
  if (!globalForDb.__cwmDb) {
    globalForDb.__cwmDb = createDb();
  }
  return globalForDb.__cwmDb;
}

/** Underlying postgres.js client for diagnostics probes (never log its URL). */
export function getSqlClient(): ReturnType<typeof postgres> {
  getDb();
  if (!globalForDb.__cwmSql) throw new Error("database client not initialized");
  return globalForDb.__cwmSql;
}

export { schema };
