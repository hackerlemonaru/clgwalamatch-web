import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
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
    max: Number(process.env.DATABASE_POOL_MAX ?? 10),
    idle_timeout: 20,
    connect_timeout: 10,
    // Neon/Supabase/pg all work over this single client.
    prepare: false,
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
