import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { markDbAttempt } from "./health";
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
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Copy .env.example to .env.local (or run docker compose up) and try again.",
    );
  }

  const sql = postgres(url, {
    // Small pool: managed Postgres (Neon pooled/session) and a ₹0 plan do not
    // want ten sockets per serverless instance, and a burst of connections is
    // exactly how a campus-WiFi user ends up with a 500.
    max: Number(process.env.DATABASE_POOL_MAX ?? 10),
    /**
     * Keep sockets warm. A Neon pooler handshake from India to ap-southeast-1
     * measured 1.5s here, versus 150ms for a warm query — so an idle socket is
     * far cheaper than a fresh one. 4 minutes sits just under Neon's own idle
     * cutoff, so we never hand back a connection the pooler already dropped.
     */
    idle_timeout: 240,
    connect_timeout: 15,
    max_lifetime: 60 * 30,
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
    debug: () => {
      markDbAttempt();
    },
  });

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

export { schema };
