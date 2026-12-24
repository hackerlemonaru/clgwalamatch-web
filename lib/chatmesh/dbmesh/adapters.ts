import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Database } from "@/lib/db";
import * as schema from "@/lib/db/schema";
import {
  classifySqlError,
  instrumentPostgresClient,
  traceQueryDispatched,
} from "@/lib/chatmesh/observability/request-trace";
import { recordAdapterCreated, recordAdapterRetired } from "./instrumentation";

export type DatabaseNodeConfig = {
  id: string;
  name?: string;
  url: string;
  maxPool?: number;
  /** How long retirement waits for in-flight transactions before closing. */
  drainTimeoutMs?: number;
};

export type DatabaseNodeAdapterStats = {
  id: string;
  name: string;
  maxPool: number;
  retired: boolean;
  retiredAt: number | null;
  closedAt: number | null;
  drainTimedOut: boolean;
  activeTransactions: number;
  totalTransactions: number;
  maxActiveTransactions: number;
  transactionErrors: number;
  transactionLatencyMs: number;
  lastSqlErrorClass: string | null;
  createdAt: number;
};

/**
 * Dedicated per-node connection adapter (Task 4). Each DatabaseMesh node gets
 * its own small pool; no query can accidentally use another node's URL.
 * Runtime transactions are counted so a replaced adapter can drain them
 * before its sockets are closed.
 */
export class DatabaseNodeAdapter {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly maxPool: number;
  readonly createdAt = Date.now();
  readonly sql: ReturnType<typeof postgres>;
  readonly db: Database;
  private readonly drainTimeoutMs: number;
  retired = false;
  retiredAt: number | null = null;
  closedAt: number | null = null;
  drainTimedOut = false;
  retirement: Promise<void> | null = null;
  private activeTransactions = 0;
  private totalTransactions = 0;
  private maxActiveTransactions = 0;
  private transactionErrors = 0;
  private transactionLatencyMs = 0;
  private lastSqlErrorClass: string | null = null;

  constructor(config: DatabaseNodeConfig) {
    this.id = config.id;
    this.name = config.name ?? config.id;
    this.url = config.url;
    this.maxPool = Math.max(1, Math.min(10, Math.round(config.maxPool ?? 2)));
    this.drainTimeoutMs = Math.max(0, config.drainTimeoutMs ?? 30_000);
    const applicationName = `chatmesh-node:${this.name}`.slice(0, 63);
    this.sql = instrumentPostgresClient(
      postgres(config.url, {
        max: this.maxPool,
        // Neon endpoints from India occasionally take >10s to connect.
        connect_timeout: 30,
        // 60s bounds stale sockets after Fluid Compute pauses; postgres.js
        // reconnects on the next query when a socket is gone.
        idle_timeout: 60,
        prepare: false,
        onnotice: () => undefined,
        connection: {
          application_name: applicationName,
          statement_timeout: 30_000,
          idle_in_transaction_session_timeout: 60_000,
        },
        debug: (_connectionId, queryText) => {
          if (typeof queryText === "string") traceQueryDispatched(queryText);
        },
      }),
    );
    const rawDb = drizzle(this.sql, {
      schema,
      casing: "snake_case",
    }) as unknown as Database;
    this.db = new Proxy(rawDb as object, {
      get: (target, prop) => {
        if (prop === "transaction") {
          return (...args: unknown[]) => {
            if (this.retired) {
              return Promise.reject(new Error(`mesh_adapter_retired:${this.id}`));
            }
            this.activeTransactions += 1;
            this.totalTransactions += 1;
            if (this.activeTransactions > this.maxActiveTransactions) {
              this.maxActiveTransactions = this.activeTransactions;
            }
            const startedAt = performance.now();
            const result = (
              rawDb.transaction as unknown as (...a: unknown[]) => Promise<unknown>
            ).apply(rawDb, args);
            return Promise.resolve(result)
              .catch((error: unknown) => {
                this.transactionErrors += 1;
                this.lastSqlErrorClass = classifySqlError(error).className;
                throw error;
              })
              .finally(() => {
                this.transactionLatencyMs +=
                  Math.round((performance.now() - startedAt) * 100) / 100;
                this.activeTransactions = Math.max(0, this.activeTransactions - 1);
              });
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(rawDb) : value;
      },
    }) as Database;
    recordAdapterCreated();
  }

  getStats(): DatabaseNodeAdapterStats {
    return {
      id: this.id,
      name: this.name,
      maxPool: this.maxPool,
      retired: this.retired,
      retiredAt: this.retiredAt,
      closedAt: this.closedAt,
      drainTimedOut: this.drainTimedOut,
      activeTransactions: this.activeTransactions,
      totalTransactions: this.totalTransactions,
      maxActiveTransactions: this.maxActiveTransactions,
      transactionErrors: this.transactionErrors,
      transactionLatencyMs: this.transactionLatencyMs,
      lastSqlErrorClass: this.lastSqlErrorClass,
      createdAt: this.createdAt,
    };
  }

  async ping(): Promise<boolean> {
    const rows = await this.sql`select 1 as ok`;
    return Number(rows[0]?.ok) === 1;
  }

  /** Current fence epoch of a partition (null when no row exists). */
  async readFenceEpoch(partitionKey: string): Promise<number | null> {
    const rows = await this.sql<{ active_epoch: string }[]>`
      select active_epoch::text as active_epoch
      from writer_fences where partition_key = ${partitionKey}
    `;
    return rows[0] ? Number(rows[0].active_epoch) : null;
  }

  /**
   * Fences/promotes this node for a partition by compare-and-swap on a strictly
   * higher epoch. Exclusive within this database: only one caller can advance
   * the row from a given epoch.
   */
  async setFenceEpoch(
    partitionKey: string,
    newEpoch: number,
    actor: string,
    options: { fencingToken?: string | null; authorityValidUntil?: Date | null } = {},
  ): Promise<{ previousEpoch: number | null; created: boolean }> {
    const token = options.fencingToken ?? null;
    const validUntil = options.authorityValidUntil ?? null;
    return this.sql.begin(async (tx) => {
      const updated = await tx<{ previous_epoch: string | null }[]>`
        update writer_fences
           set previous_epoch = active_epoch,
               active_epoch = ${newEpoch}::bigint,
               fenced_at = now(),
               fenced_by = ${actor},
               fencing_token = coalesce(${token}::text, fencing_token),
               authority_valid_until = coalesce(${validUntil}::timestamptz, authority_valid_until),
               updated_at = now()
         where partition_key = ${partitionKey}
           and active_epoch < ${newEpoch}::bigint
         returning previous_epoch::text as previous_epoch
      `;
      if (updated[0]) {
        return { previousEpoch: Number(updated[0].previous_epoch ?? 0), created: false };
      }
      const existing = await tx<{ active_epoch: string }[]>`
        select active_epoch::text as active_epoch from writer_fences
         where partition_key = ${partitionKey}
      `;
      if (existing[0]) {
        throw new Error(
          `chatmesh_epoch_not_advanced: partition=${partitionKey} active=${existing[0].active_epoch} requested=${newEpoch}`,
        );
      }
      await tx`
        insert into writer_fences
          (partition_key, active_epoch, fenced_at, fenced_by, fencing_token, authority_valid_until, updated_at)
        values (${partitionKey}, ${newEpoch}::bigint, now(), ${actor}, ${token}, ${validUntil}, now())
      `;
      return { previousEpoch: null, created: true };
    });
  }

  /** Current fence row details needed by the bounded authority checks. */
  async readFenceRow(partitionKey: string): Promise<{
    activeEpoch: number;
    fencingToken: string | null;
    authorityValidUntil: Date | null;
  } | null> {
    const rows = await this.sql<
      {
        active_epoch: string;
        fencing_token: string | null;
        authority_valid_until: Date | null;
      }[]
    >`
      select active_epoch::text as active_epoch, fencing_token, authority_valid_until
      from writer_fences where partition_key = ${partitionKey}
    `;
    if (!rows[0]) return null;
    return {
      activeEpoch: Number(rows[0].active_epoch),
      fencingToken: rows[0].fencing_token,
      authorityValidUntil: rows[0].authority_valid_until
        ? new Date(rows[0].authority_valid_until)
        : null,
    };
  }

  /**
   * Binds the placement fencing token to an existing fence epoch when the row
   * was created by an older version. Refuses to overwrite a different token
   * at the same epoch (that would hide a split-authority state).
   */
  async ensureFenceToken(
    partitionKey: string,
    epoch: number,
    token: string,
  ): Promise<void> {
    await this.sql`
      update writer_fences
         set fencing_token = ${token}
       where partition_key = ${partitionKey}
         and active_epoch = ${epoch}::bigint
         and (fencing_token is null or fencing_token = ${token})
    `;
    const row = await this.readFenceRow(partitionKey);
    if (row && row.activeEpoch === epoch && row.fencingToken !== token) {
      throw new Error(
        `chatmesh_fence_token_mismatch: partition=${partitionKey} epoch=${epoch}`,
      );
    }
  }

  /** Returns the current fence token without exposing other columns. */
  async readFenceToken(partitionKey: string): Promise<string | null> {
    return (await this.readFenceRow(partitionKey))?.fencingToken ?? null;
  }

  /**
   * Stops new transactions, waits for admitted transactions to finish (bounded
   * by drainTimeoutMs), then ends the pool. Idempotent and safe to call on a
   * replaced or removed adapter.
   */
  drainAndClose(timeoutMs = this.drainTimeoutMs): Promise<void> {
    if (!this.retired) {
      this.retired = true;
      this.retiredAt = Date.now();
      recordAdapterRetired();
    }
    if (this.retirement) return this.retirement;
    this.retirement = (async () => {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      while (this.activeTransactions > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (this.activeTransactions > 0) this.drainTimedOut = true;
      await this.sql.end({ timeout: 3 }).catch(() => undefined);
      this.closedAt = Date.now();
    })();
    return this.retirement;
  }

  async close(): Promise<void> {
    await this.drainAndClose();
  }
}

export function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`unsafe identifier: ${name}`);
  return `"${name}"`;
}

export function loadMigrations(dir = path.join(process.cwd(), "drizzle")): {
  tag: string;
  sql: string;
  hash: string;
  when: number;
}[] {
  const journalPath = path.join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  const files = new Set(
    readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => name.replace(/\.sql$/, "")),
  );
  const entries: { tag: string; sql: string; hash: string; when: number }[] = [];
  for (const entry of journal.entries) {
    if (!files.has(entry.tag)) continue;
    const sql = readFileSync(path.join(dir, `${entry.tag}.sql`), "utf8");
    entries.push({
      tag: entry.tag,
      sql,
      hash: createHash("sha256").update(sql).digest("hex"),
      when: entry.when,
    });
  }
  return entries;
}

/**
 * Applies missing Drizzle migrations from a plain SQL URL. Used for fresh
 * DatabaseMesh nodes and isolated staging databases.
 */
export async function applyMigrationsToUrl(
  url: string,
  dir = path.join(process.cwd(), "drizzle"),
): Promise<{ applied: number; skipped: number }> {
  // Mandatory target guard before any migration DDL (create schema/table or
  // migration statements). Fails closed on production/unknown cloud targets.
  const { assertDatabaseTarget } =
    await import("@/lib/chatmesh/safety/database-identity");
  await assertDatabaseTarget({ url, operation: "migrations" });
  const sql = postgres(url, {
    max: 1,
    connect_timeout: 15,
    prepare: false,
    onnotice: () => undefined,
  });
  try {
    await sql`create schema if not exists drizzle`;
    await sql`
      create table if not exists drizzle.__drizzle_migrations (
        id serial primary key,
        hash text not null,
        created_at bigint
      )
    `;
    const rows = await sql<
      { hash: string }[]
    >`select hash from drizzle.__drizzle_migrations`;
    const appliedHashes = new Set(rows.map((row) => row.hash));
    let applied = 0;
    let skipped = 0;
    for (const entry of loadMigrations(dir)) {
      if (appliedHashes.has(entry.hash)) {
        skipped += 1;
        continue;
      }
      const statements = entry.sql
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean);
      for (const statement of statements) {
        try {
          await sql.unsafe(statement);
        } catch (error) {
          throw new Error(
            `migration ${entry.tag} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      await sql`
        insert into drizzle.__drizzle_migrations (hash, created_at)
        values (${entry.hash}, ${entry.when})
      `;
      applied += 1;
    }
    return { applied, skipped };
  } finally {
    await sql.end({ timeout: 3 }).catch(() => undefined);
  }
}
