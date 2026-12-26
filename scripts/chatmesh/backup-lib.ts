/**
 * Backup primitives shared by scripts/chatmesh/backup.ts and restore-test.ts.
 *
 * - Daily: full logical dump (every public table, FK-safe order) -> gzip ->
 *   AES-256-GCM envelope -> R2 (private prefix) or a local directory.
 * - Checkpoint (15 min): compact consistency manifest of per-table row counts,
 *   checksums of chat-critical tables and stream watermarks -> same encryption.
 * - Restore: decrypt -> gunzip -> insert rows in FK order using
 *   jsonb_populate_record, then verify counts against the manifest.
 *
 * Pure JS (no pg_dump), so it works anywhere Node runs.
 */
import { createGzip, createGunzip, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { PassThrough, Readable, Transform } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import path from "node:path";
import type postgres from "postgres";
import { AwsClient } from "aws4fetch";
import {
  createBackupDecryptStream,
  createBackupEncryptStream,
} from "@/lib/chatmesh/backup/crypto";

export type Sql = ReturnType<typeof postgres>;

export const CRITICAL_TABLES = [
  "matches",
  "conversation_streams",
  "conversation_inbox",
  "messages",
  "message_events",
  "outbox_events",
  "deletion_jobs",
  "media_orphans",
  "provider_nodes",
  "provider_quota_samples",
  "attachment_intents",
  "sessions",
  "admin_audit_log",
  "safety_audit_log",
];

/** Records that must survive backup/restore unchanged (deletion + revocation). */
export const PRESERVED_RECORD_TABLES = [
  "deletion_jobs",
  "media_orphans",
  "sessions",
  "verifications",
  "admin_audit_log",
  "safety_audit_log",
];

export type DumpTable = { name: string; rows: number };
export type DumpManifest = {
  format: "chatmesh-backup";
  version: 1;
  kind: "checkpoint" | "daily";
  createdAt: string;
  /** Highest applied drizzle migration id at backup time (schema compatibility). */
  schemaVersion?: number | null;
  tables: DumpTable[];
  checksums: Record<string, string>;
  watermarks?: Record<string, unknown>;
  /** B94 cluster backup metadata (control artifact carries the cluster map). */
  cluster?: Record<string, unknown>;
  totalRows: number;
  encryption: "AES-256-GCM";
  /** Identity of the source database recorded at backup time (no secrets). */
  source?: {
    host: string;
    database: string;
    fingerprint: string;
    environment: string;
    objectPrefix: string;
    trigger: string;
  };
};

export async function listTables(sql: Sql): Promise<string[]> {
  const rows = await sql<{ relname: string }[]>`
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
    order by c.relname
  `;
  return rows.map((row) => row.relname);
}

/**
 * Orders tables so referenced (parent) tables come before referencing
 * (child) tables. Ties are broken alphabetically; a cycle falls back to the
 * remaining tables in alphabetical order.
 */
export async function orderTablesByDependency(
  sql: Sql,
  tables: string[],
): Promise<string[]> {
  const known = new Set(tables);
  const rows = await sql<{ child: string; parent: string }[]>`
    select child.relname as child, parent.relname as parent
    from pg_constraint con
    join pg_class child on child.oid = con.conrelid
    join pg_class parent on parent.oid = con.confrelid
    join pg_namespace n on n.oid = child.relnamespace
    where con.contype = 'f' and n.nspname = 'public'
  `;
  const children = new Map<string, Set<string>>();
  const parents = new Map<string, Set<string>>();
  for (const table of tables) {
    children.set(table, new Set());
    parents.set(table, new Set());
  }
  for (const row of rows) {
    if (!known.has(row.child) || !known.has(row.parent) || row.child === row.parent)
      continue;
    children.get(row.parent)!.add(row.child);
    parents.get(row.child)!.add(row.parent);
  }
  const ready = tables.filter((table) => parents.get(table)!.size === 0).sort();
  const ordered: string[] = [];
  while (ready.length > 0) {
    const next = ready.shift()!;
    ordered.push(next);
    for (const child of children.get(next)!) {
      const remaining = parents.get(child)!;
      remaining.delete(next);
      if (remaining.size === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }
  if (ordered.length < tables.length) {
    for (const table of tables) {
      if (!ordered.includes(table)) ordered.push(table);
    }
  }
  return ordered;
}

async function chunkedRows<T>(
  sql: Sql,
  query: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    // Canonical checksums must not depend on the server/session timezone,
    // database collation, or float text precision defaults.
    await tx.unsafe("set local timezone = 'UTC'");
    await tx.unsafe("set local extra_float_digits = 3");
    return query(tx as unknown as postgres.TransactionSql);
  }) as Promise<T>;
}

export async function computeTableChecksum(
  sql: Sql,
  table: string,
): Promise<{ rows: number; checksum: string }> {
  const result = await chunkedRows(sql, async (tx) => {
    const rows = await tx<{ count: string; hash: string }[]>`
      select count(*)::text as count,
             md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by to_jsonb(t)::text collate "C"), '')) as hash
      from ${tx(table)} t
    `;
    return rows[0]!;
  });
  return { rows: Number(result.count), checksum: result.hash };
}

export async function collectSchemaVersion(sql: Sql): Promise<number | null> {
  try {
    const rows = await sql<{ max_id: string | null }[]>`
      select max(id)::text as max_id from drizzle.__drizzle_migrations
    `;
    const value = rows[0]?.max_id;
    return value === null || value === undefined ? null : Number(value);
  } catch {
    return null;
  }
}

export async function collectWatermarks(sql: Sql): Promise<Record<string, unknown>> {
  // One repeatable-read statement collects stream, message and deletion
  // watermarks together (previously two transactions).
  const row = await chunkedRows(sql, async (tx) => {
    const rows = await tx<
      {
        streams: string;
        max_sequence: string;
        min_sequence: string;
        total_messages: string;
        deletion_total: string;
        deletion_pending: string;
      }[]
    >`
      select
        (select count(*) from conversation_streams)::text as streams,
        (select coalesce(max(last_sequence), 0) from conversation_streams)::text as max_sequence,
        (select coalesce(min(min_replay_sequence), 0) from conversation_streams)::text as min_sequence,
        (select count(*) from messages)::text as total_messages,
        (select count(*) from deletion_jobs)::text as deletion_total,
        (select count(*) filter (where status <> 'done') from deletion_jobs)::text as deletion_pending
    `;
    return rows[0]!;
  });
  return {
    conversationStreams: Number(row.streams),
    maxLastSequence: Number(row.max_sequence),
    minReplaySequence: Number(row.min_sequence),
    messages: Number(row.total_messages),
    deletionJobs: Number(row.deletion_total),
    deletionJobsPending: Number(row.deletion_pending),
  };
}

/** Builds a consistency manifest (used directly for 15-minute checkpoints). */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Checkpoint manifest in a bounded number of queries regardless of table count:
 * table counts are one UNION ALL statement, the 14 critical checksums run in
 * one repeatable-read statement, and watermarks are one statement. Previously
 * checkpoints issued one count per table (54) and one transaction per
 * critical checksum (14) for 127 measured queries.
 */
export async function buildCheckpointManifest(
  sql: Sql,
  createdAt = new Date(),
): Promise<DumpManifest> {
  const tables = await orderTablesByDependency(sql, await listTables(sql));
  const countQuery = tables
    .map(
      (table) =>
        `select ${quoteLiteral(table)} as name, count(*)::text as count from ${quoteIdent(table)}`,
    )
    .join(" union all ");
  const countRows = await chunkedRows(sql, async (tx) => {
    if (!countQuery) return [] as { name: string; count: string }[];
    return tx.unsafe<{ name: string; count: string }[]>(countQuery);
  });
  const countMap = new Map(countRows.map((row) => [row.name, Number(row.count)]));
  const counts: DumpTable[] = tables.map((name) => ({
    name,
    rows: countMap.get(name) ?? 0,
  }));

  const criticalTables = CRITICAL_TABLES.filter((table) => tables.includes(table));
  const checksumQuery = criticalTables
    .map(
      (table) =>
        `select ${quoteLiteral(table)} as name, count(*)::text as count, ` +
        `md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by to_jsonb(t)::text), '')) as hash ` +
        `from ${quoteIdent(table)} t`,
    )
    .join(" union all ");
  const checksumRows = await chunkedRows(sql, async (tx) => {
    if (!checksumQuery) return [] as { name: string; hash: string }[];
    return tx.unsafe<{ name: string; hash: string }[]>(checksumQuery);
  });
  const checksums: Record<string, string> = {};
  for (const row of checksumRows) checksums[row.name] = row.hash;
  return {
    format: "chatmesh-backup",
    version: 1,
    kind: "checkpoint",
    createdAt: createdAt.toISOString(),
    schemaVersion: await collectSchemaVersion(sql),
    tables: counts,
    checksums,
    watermarks: await collectWatermarks(sql),
    totalRows: counts.reduce((sum, entry) => sum + entry.rows, 0),
    encryption: "AES-256-GCM",
  };
}

const CHUNK_SIZE = 500;

/**
 * Streams a full logical dump as gzipped JSON-lines:
 *   header line, one line per table chunk {"table","rows":[...]}, manifest line.
 */
export async function buildDailyDump(
  sql: Sql,
  createdAt = new Date(),
): Promise<{ gzipped: Buffer; manifest: DumpManifest }> {
  const tables = await orderTablesByDependency(sql, await listTables(sql));
  const gz = createGzip({ level: 6 });
  const chunks: Buffer[] = [];
  gz.on("data", (chunk: Buffer) => chunks.push(chunk));
  const finished = new Promise<void>((resolve, reject) => {
    gz.on("end", () => resolve());
    gz.on("error", reject);
  });
  const writeLine = (value: unknown) => {
    gz.write(`${JSON.stringify(value)}\n`);
  };
  writeLine({
    format: "chatmesh-dump",
    version: 1,
    kind: "daily",
    createdAt: createdAt.toISOString(),
  });

  const tableCounts: DumpTable[] = [];
  const checksums: Record<string, string> = {};
  await chunkedRows(sql, async (tx) => {
    for (const table of tables) {
      const identity = await tx<{ column_name: string; is_identity: string }[]>`
        select column_name, is_identity
        from information_schema.columns
        where table_schema = 'public' and table_name = ${table}
      `;
      void identity;
      let offset = 0;
      let tableRows = 0;
      for (;;) {
        const rows = await tx<{ rows: unknown[] }[]>`
          select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as rows
          from (
            select * from ${tx(table)} order by ctid limit ${CHUNK_SIZE} offset ${offset}
          ) t
        `;
        const batch = rows[0]?.rows ?? [];
        if (batch.length === 0) break;
        writeLine({ table, rows: batch });
        tableRows += batch.length;
        offset += batch.length;
        if (batch.length < CHUNK_SIZE) break;
      }
      tableCounts.push({ name: table, rows: tableRows });
      if (CRITICAL_TABLES.includes(table)) {
        const agg = await tx<{ hash: string }[]>`
          select md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by to_jsonb(t)::text), '')) as hash
          from ${tx(table)} t
        `;
        checksums[table] = agg[0]!.hash;
      }
    }
  });

  const manifest: DumpManifest = {
    format: "chatmesh-backup",
    version: 1,
    kind: "daily",
    createdAt: createdAt.toISOString(),
    schemaVersion: await collectSchemaVersion(sql),
    tables: tableCounts,
    checksums,
    watermarks: await collectWatermarks(sql),
    totalRows: tableCounts.reduce((sum, entry) => sum + entry.rows, 0),
    encryption: "AES-256-GCM",
  };
  writeLine({ _manifest: manifest });
  gz.end();
  await finished;
  const gzipped = Buffer.concat(chunks);
  // Bounded memory guard: refuse to keep building beyond the configured cap.
  const maxBytes =
    Math.max(16, Number(process.env.BACKUP_MAX_PLAIN_MB ?? 512) || 512) * 1024 * 1024;
  if (gzipped.byteLength > maxBytes) {
    throw new Error(
      `backup exceeds BACKUP_MAX_PLAIN_MB (${gzipped.byteLength} > ${maxBytes}); use partitioned backups`,
    );
  }
  return { gzipped, manifest };
}

export function parseDump(gzipped: Buffer): {
  header: { format: string; version: number; kind: string; createdAt: string };
  chunks: { table: string; rows: Record<string, unknown>[] }[];
  manifest: DumpManifest;
} {
  const text = gunzipSync(gzipped).toString("utf8");
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length < 2) throw new Error("dump file is empty");
  const header = JSON.parse(lines[0]!) as {
    format: string;
    version: number;
    kind: string;
    createdAt: string;
  };
  if (header.format !== "chatmesh-dump" || header.version !== 1) {
    throw new Error("unsupported dump format");
  }
  const last = JSON.parse(lines[lines.length - 1]!) as { _manifest?: DumpManifest };
  if (!last._manifest) throw new Error("dump manifest missing");
  const chunks: { table: string; rows: Record<string, unknown>[] }[] = [];
  for (let i = 1; i < lines.length - 1; i += 1) {
    const parsed = JSON.parse(lines[i]!) as {
      table: string;
      rows: Record<string, unknown>[];
    };
    chunks.push(parsed);
  }
  return { header, chunks, manifest: last._manifest };
}

/**
 * Restores a parsed dump into a database whose schema already exists.
 * Runs in one transaction; rows are inserted in the dump's FK-safe order.
 */
export async function restoreParsedDump(
  sql: Sql,
  parsed: ReturnType<typeof parseDump>,
): Promise<Record<string, number>> {
  const { chunks, manifest } = parsed;
  const byTable = new Map<string, Record<string, unknown>[]>();
  for (const chunk of chunks) {
    const list = byTable.get(chunk.table) ?? [];
    list.push(...chunk.rows);
    byTable.set(chunk.table, list);
  }
  const restoredCounts: Record<string, number> = {};
  await sql.begin(async (tx) => {
    for (const entry of manifest.tables) {
      const rows = byTable.get(entry.name) ?? [];
      if (rows.length === 0) {
        restoredCounts[entry.name] = 0;
        continue;
      }
      const columns = await tx<
        { column_name: string; is_generated: string; is_identity: string }[]
      >`
        select column_name, is_generated, is_identity
        from information_schema.columns
        where table_schema = 'public' and table_name = ${entry.name}
        order by ordinal_position
      `;
      const insertable = columns.filter((column) => column.is_generated !== "ALWAYS");
      const columnList = insertable
        .map((column) => `"${column.column_name.replace(/"/g, '""')}"`)
        .join(", ");
      const hasAlwaysIdentity = insertable.some(
        (column) => column.is_identity === "ALWAYS",
      );
      const overriding = hasAlwaysIdentity ? "overriding system value " : "";
      for (const row of rows) {
        try {
          await tx.unsafe(
            `insert into "${entry.name.replace(/"/g, '""')}" (${columnList}) ${overriding}select ${columnList} from jsonb_populate_record(null::"${entry.name.replace(/"/g, '""')}", $1::text::jsonb)`,
            [JSON.stringify(row)],
          );
        } catch (error) {
          throw new Error(
            `restore failed on table ${entry.name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      restoredCounts[entry.name] = rows.length;
    }
  });
  return restoredCounts;
}

export async function verifyRestoredCounts(
  sql: Sql,
  manifest: DumpManifest,
): Promise<{
  ok: boolean;
  mismatches: { table: string; expected: number; actual: number }[];
}> {
  const mismatches: { table: string; expected: number; actual: number }[] = [];
  for (const entry of manifest.tables) {
    const rows = await sql<{ count: string }[]>`
      select count(*)::text as count from ${sql(entry.name)}
    `;
    const actual = Number(rows[0]!.count);
    if (actual !== entry.rows) {
      mismatches.push({ table: entry.name, expected: entry.rows, actual });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * Content verification for a restore drill: recompute the critical-table
 * checksums recorded in the daily manifest. Row counts alone can pass with
 * corrupted or truncated content; checksums catch that.
 */
export async function verifyRestoredIntegrity(
  sql: Sql,
  manifest: DumpManifest,
): Promise<{
  ok: boolean;
  checksums: Record<string, { expected: string; actual: string; match: boolean }>;
  mismatches: string[];
}> {
  const checksums: Record<string, { expected: string; actual: string; match: boolean }> =
    {};
  const mismatches: string[] = [];
  for (const [table, expected] of Object.entries(manifest.checksums ?? {})) {
    if (!/^[a-z_][a-z0-9_]*$/.test(table)) continue;
    try {
      const actual = (await computeTableChecksum(sql, table)).checksum;
      const match = actual === expected;
      checksums[table] = { expected, actual, match };
      if (!match) mismatches.push(table);
    } catch (error) {
      mismatches.push(table);
      checksums[table] = {
        expected,
        actual: `error:${error instanceof Error ? error.message : "unknown"}`,
        match: false,
      };
    }
  }
  return { ok: mismatches.length === 0, checksums, mismatches };
}

/* ------------------------------ storage ------------------------------ */

export type R2Config = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string;
};

export function r2ConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): R2Config | null {
  const accountId = env.R2_ACCOUNT_ID;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  const bucket = env.R2_BUCKET;
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  const endpoint =
    env.R2_ENDPOINT?.replace(/\/$/, "") ??
    `https://${accountId}.r2.cloudflarestorage.com`;
  return { accountId, accessKeyId, secretAccessKey, bucket, endpoint };
}

export type BackupTarget = {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  /** Streaming upload (bounded memory). Returns number of bytes uploaded. */
  putStream?(
    key: string,
    body: Readable,
    contentType: string,
  ): Promise<{ bytes: number }>;
  /** Streaming download; null when the object does not exist. */
  getStream?(key: string): Promise<Readable | null>;
  list(prefix: string): Promise<{ key: string; lastModified?: Date; size?: number }[]>;
  delete(key: string): Promise<void>;
  describe(key: string): string;
};

function encodeKey(key: string): string {
  return key
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

export class R2Target implements BackupTarget {
  private readonly client: AwsClient;
  constructor(private readonly config: R2Config) {
    this.client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: "s3",
      region: "auto",
    });
  }
  private url(key: string): string {
    return `${this.config.endpoint}/${this.config.bucket}/${encodeKey(key)}`;
  }
  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    const res = await this.client.fetch(this.url(key), {
      method: "PUT",
      body: body as unknown as BodyInit,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(body.byteLength),
        "Cache-Control": "private, no-store",
      },
    });
    if (!res.ok) throw new Error(`r2_put_${res.status}`);
  }
  async get(key: string): Promise<Buffer | null> {
    const res = await this.client.fetch(this.url(key), { method: "GET" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`r2_get_${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  async putStream(
    key: string,
    body: Readable,
    contentType: string,
  ): Promise<{ bytes: number }> {
    // Spool to a temporary file with bounded memory, then upload the file as a
    // stream with an exact Content-Length.
    const tmp = path.join(os.tmpdir(), `cwm-backup-${process.pid}-${Date.now()}.tmp`);
    try {
      await pipeline(body, createWriteStream(tmp));
      const info = await stat(tmp);
      const webStream = Readable.toWeb(createReadStream(tmp)) as unknown as BodyInit;
      const res = await this.client.fetch(this.url(key), {
        method: "PUT",
        body: webStream,
        duplex: "half",
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(info.size),
          "Cache-Control": "private, no-store",
        },
      } as unknown as RequestInit);
      if (!res.ok) throw new Error(`r2_put_${res.status}`);
      return { bytes: info.size };
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }
  async getStream(key: string): Promise<Readable | null> {
    const res = await this.client.fetch(this.url(key), { method: "GET" });
    if (res.status === 404) return null;
    if (!res.ok || !res.body) throw new Error(`r2_get_${res.status}`);
    return Readable.fromWeb(res.body as unknown as WebReadableStream);
  }
  async list(
    prefix: string,
  ): Promise<{ key: string; lastModified?: Date; size?: number }[]> {
    const out: { key: string; lastModified?: Date; size?: number }[] = [];
    let token: string | undefined;
    for (;;) {
      const params = new URLSearchParams({
        "list-type": "2",
        prefix,
        "max-keys": "1000",
      });
      if (token) params.set("continuation-token", token);
      const res = await this.client.fetch(
        `${this.config.endpoint}/${this.config.bucket}?${params.toString()}`,
        { method: "GET" },
      );
      if (!res.ok) throw new Error(`r2_list_${res.status}`);
      const xml = await res.text();
      for (const block of xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? []) {
        const key = block.match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
        if (!key) continue;
        const modified = block.match(/<LastModified>([\s\S]*?)<\/LastModified>/)?.[1];
        const size = block.match(/<Size>(\d+)<\/Size>/)?.[1];
        out.push({
          key: decodeXml(key),
          lastModified: modified ? new Date(modified) : undefined,
          size: size ? Number(size) : undefined,
        });
      }
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
      token = xml.match(
        /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/,
      )?.[1];
      if (!truncated || !token) break;
    }
    return out;
  }
  async delete(key: string): Promise<void> {
    const res = await this.client.fetch(this.url(key), { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw new Error(`r2_delete_${res.status}`);
  }
  describe(key: string): string {
    return `r2://${this.config.bucket}/${key}`;
  }
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** Disk-space guard shared by backup scripts and tests (disk exhaustion). */
export function assertBackupDiskSpace(freeBytes: number, minFreeMb = 512): void {
  const guard = Math.max(64, Number(minFreeMb) || 512);
  const freeMb = freeBytes / 1048576;
  if (Number.isFinite(freeMb) && freeMb < guard) {
    throw new Error(
      `backup aborted: free disk ${Math.round(freeMb)} MiB below ${guard} MiB guard`,
    );
  }
}

/** Schema compatibility: a restore target must be at least the backup's migration. */
export function isSchemaCompatible(
  manifestSchemaVersion: number | null | undefined,
  targetSchemaVersion: number | null,
): boolean {
  if (manifestSchemaVersion === undefined || manifestSchemaVersion === null) return true;
  return targetSchemaVersion !== null && targetSchemaVersion >= manifestSchemaVersion;
}

/** Local directory target (same key layout). Used for tests and offline dev. */
export class LocalDirTarget implements BackupTarget {
  constructor(private readonly dir: string) {}
  private file(key: string): string {
    return path.join(this.dir, key);
  }
  async put(key: string, body: Buffer): Promise<void> {
    const file = this.file(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.file(key));
    } catch {
      return null;
    }
  }
  async putStream(
    key: string,
    body: Readable,
    contentType?: string,
  ): Promise<{ bytes: number }> {
    void contentType;
    const file = this.file(key);
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.part`;
    try {
      await pipeline(body, createWriteStream(tmp));
      const info = await stat(tmp);
      await unlink(file).catch(() => undefined);
      const { rename } = await import("node:fs/promises");
      await rename(tmp, file);
      return { bytes: info.size };
    } catch (error) {
      // Never leave a partial .part file or a half-written final artifact.
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }
  async getStream(key: string): Promise<Readable | null> {
    const file = this.file(key);
    try {
      await stat(file);
    } catch {
      return null;
    }
    return createReadStream(file);
  }
  async list(
    prefix: string,
  ): Promise<{ key: string; lastModified?: Date; size?: number }[]> {
    const out: { key: string; lastModified?: Date; size?: number }[] = [];
    const root = path.join(this.dir, prefix);
    let entries: string[];
    try {
      entries = await readdir(root, { recursive: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      const relative = entry.split(path.sep).join("/");
      const key = `${prefix.replace(/\/$/, "")}/${relative}`;
      try {
        const info = await stat(this.file(key));
        if (info.isFile()) out.push({ key, lastModified: info.mtime, size: info.size });
      } catch {
        // ignore races
      }
    }
    return out;
  }
  async delete(key: string): Promise<void> {
    try {
      await unlink(this.file(key));
    } catch {
      // already gone
    }
  }
  describe(key: string): string {
    return `local://${this.file(key)}`;
  }
}

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/* ------------------- streaming backup + restore (B61) ------------------- */

function hashTap(algorithm: "sha256" | "sha1" = "sha256") {
  const hash = createHash(algorithm);
  const tap = new Transform({
    transform(
      chunk: Buffer,
      _enc: BufferEncoding,
      cb: (err: Error | null, data?: Buffer) => void,
    ) {
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  return {
    tap,
    digest: () => hash.digest("hex"),
  };
}

/**
 * Streams a full logical dump as gzipped JSON-lines with a bounded buffer.
 * Yields the header line, chunk lines (500 rows) in FK-safe table order, and
 * the manifest line. A dedicated reserved connection holds a repeatable-read
 * read-only snapshot so the dump is consistent.
 */
export async function* streamDailyDumpLines(
  sql: Sql,
  createdAt = new Date(),
  source?: DumpManifest["source"],
  extraManifest?: Record<string, unknown>,
): AsyncGenerator<string, void, void> {
  const tables = await orderTablesByDependency(sql, await listTables(sql));
  const reserved = await sql.reserve();
  let inTransaction = false;
  let released = false;
  const releaseReserved = () => {
    if (released) return;
    released = true;
    reserved.release();
  };
  try {
    await reserved.unsafe("begin isolation level repeatable read read only");
    await reserved.unsafe("set local timezone = 'UTC'");
    await reserved.unsafe("set local extra_float_digits = 3");
    inTransaction = true;
    yield `${JSON.stringify({
      format: "chatmesh-dump",
      version: 1,
      kind: "daily",
      createdAt: createdAt.toISOString(),
    })}\n`;

    // One statement checks which tables are non-empty. Most ChatMesh tables
    // are empty in a small staging database; this removes ~60 sequential
    // round trips from the backup critical path (B98).
    const presenceRows = tables.length
      ? await reserved.unsafe<{ name: string; present: boolean }[]>(
          tables
            .map(
              (table) =>
                `select ${quoteLiteral(table)}::text as name, exists(select 1 from ${quoteIdent(table)}) as present`,
            )
            .join(" union all "),
        )
      : [];
    const present = new Map(presenceRows.map((row) => [row.name, Boolean(row.present)]));

    // One repeatable-read statement computes all critical-table checksums,
    // including empty tables, instead of one query per critical table.
    const criticalTables = CRITICAL_TABLES.filter((table) => tables.includes(table));
    const checksumRows = criticalTables.length
      ? await reserved.unsafe<{ name: string; hash: string }[]>(
          criticalTables
            .map(
              (table) =>
                `select ${quoteLiteral(table)}::text as name, ` +
                `md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by to_jsonb(t)::text collate "C"), '')) as hash ` +
                `from ${quoteIdent(table)} t`,
            )
            .join(" union all "),
        )
      : [];
    const checksums: Record<string, string> = {};
    for (const row of checksumRows) checksums[row.name] = row.hash;

    const tableCounts: DumpTable[] = [];
    for (const table of tables) {
      if (!present.get(table)) {
        tableCounts.push({ name: table, rows: 0 });
        continue;
      }
      let offset = 0;
      let tableRows = 0;
      const chunk = 500;
      for (;;) {
        const rows = await reserved<{ rows: unknown[] }[]>`
          select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as rows
          from (
            select * from ${reserved(table)} order by ctid limit ${chunk} offset ${offset}
          ) t
        `;
        const batch = rows[0]?.rows ?? [];
        if (batch.length === 0) break;
        yield `${JSON.stringify({ table, rows: batch })}\n`;
        tableRows += batch.length;
        offset += batch.length;
        if (batch.length < chunk) break;
      }
      tableCounts.push({ name: table, rows: tableRows });
    }

    // Schema version and watermarks are collected inside the same snapshot so
    // the manifest describes the exact dumped snapshot in one round trip each.
    let schemaVersion: number | null = null;
    try {
      const versionRows = await reserved<{ max_id: string | null }[]>`
        select max(id)::text as max_id from drizzle.__drizzle_migrations
      `;
      const value = versionRows[0]?.max_id;
      schemaVersion = value === null || value === undefined ? null : Number(value);
    } catch {
      schemaVersion = null;
    }
    const watermarkRows = await reserved<
      {
        streams: string;
        max_sequence: string;
        min_sequence: string;
        total_messages: string;
        deletion_total: string;
        deletion_pending: string;
      }[]
    >`
      select
        (select count(*) from conversation_streams)::text as streams,
        (select coalesce(max(last_sequence), 0) from conversation_streams)::text as max_sequence,
        (select coalesce(min(min_replay_sequence), 0) from conversation_streams)::text as min_sequence,
        (select count(*) from messages)::text as total_messages,
        (select count(*) from deletion_jobs)::text as deletion_total,
        (select count(*) filter (where status <> 'done') from deletion_jobs)::text as deletion_pending
    `;
    const wm = watermarkRows[0]!;
    const watermarks = {
      conversationStreams: Number(wm.streams),
      maxLastSequence: Number(wm.max_sequence),
      minReplaySequence: Number(wm.min_sequence),
      messages: Number(wm.total_messages),
      deletionJobs: Number(wm.deletion_total),
      deletionJobsPending: Number(wm.deletion_pending),
    };

    await reserved.unsafe("commit");
    inTransaction = false;
    releaseReserved();

    const manifest: DumpManifest = {
      format: "chatmesh-backup",
      version: 1,
      kind: "daily",
      createdAt: createdAt.toISOString(),
      schemaVersion,
      tables: tableCounts,
      checksums,
      watermarks,
      totalRows: tableCounts.reduce((sum, entry) => sum + entry.rows, 0),
      encryption: "AES-256-GCM",
      ...(source ? { source } : {}),
      ...(extraManifest ? { ...extraManifest } : {}),
    };
    yield `${JSON.stringify({ _manifest: manifest })}\n`;
  } finally {
    if (inTransaction) {
      await reserved.unsafe("rollback").catch(() => undefined);
    }
    releaseReserved();
  }
}

export type StreamingBackupResult = {
  manifest: DumpManifest;
  encryptedBytes: number;
  encryptedSha256: string;
  gzipSha256: string;
};

/**
 * Streams dump -> gzip -> chunked authenticated encryption -> identical-length
 * ciphertext target with bounded buffers (64 KiB chunks). Returns the manifest
 * and both content digests.
 */
export async function streamDailyBackup(input: {
  sql: Sql;
  target: BackupTarget;
  objectKey: string;
  key: Buffer;
  createdAt?: Date;
  source?: DumpManifest["source"];
  extraManifest?: Record<string, unknown>;
}): Promise<StreamingBackupResult> {
  const createdAt = input.createdAt ?? new Date();
  let manifest: DumpManifest | null = null;
  async function* linesWithManifest() {
    for await (const line of streamDailyDumpLines(
      input.sql,
      createdAt,
      input.source,
      input.extraManifest,
    )) {
      if (line.includes('"_manifest"')) {
        try {
          manifest = (JSON.parse(line) as { _manifest: DumpManifest })._manifest;
        } catch {
          // keep streaming; restore will validate
        }
      }
      yield line;
    }
  }
  const source = Readable.from(linesWithManifest());
  const gzip = createGzip({ level: 6 });
  const gzipHash = hashTap();
  const encrypt = createBackupEncryptStream(input.key);
  const cipherHash = hashTap();

  const body = source.pipe(gzip).pipe(gzipHash.tap).pipe(encrypt).pipe(cipherHash.tap);
  let encryptedBytes = 0;
  if (input.target.putStream) {
    const result = await input.target.putStream(
      input.objectKey,
      body,
      "application/octet-stream",
    );
    encryptedBytes = result.bytes;
  } else {
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(chunk as Buffer);
    const buffer = Buffer.concat(chunks);
    await input.target.put(input.objectKey, buffer, "application/octet-stream");
    encryptedBytes = buffer.length;
  }
  if (!manifest) throw new Error("streaming backup finished without a manifest");
  return {
    manifest,
    encryptedBytes,
    encryptedSha256: cipherHash.digest(),
    gzipSha256: gzipHash.digest(),
  };
}

/**
 * Streaming restore: decrypt -> gunzip -> parse JSON lines -> insert rows in
 * bounded batches inside one transaction. Memory stays bounded by one chunk
 * (500 rows) plus stream buffers.
 */
export async function restoreEncryptedStream(input: {
  encrypted: Readable;
  key: Buffer;
  targetSql: Sql;
  /** Clear migrated seed rows (e.g. default writer_fences) before restoring. */
  truncateTarget?: boolean;
}): Promise<{
  manifest: DumpManifest;
  restoredCounts: Record<string, number>;
}> {
  const decrypt = createBackupDecryptStream(input.key);
  const gunzip = createGunzip();
  // Pipeline into a PassThrough and destroy it on failure so decryption or
  // gunzip errors reach the for-await consumer instead of hanging/unhandled.
  const plain = new PassThrough();
  const streamDone = pipeline(input.encrypted, decrypt, gunzip, plain);
  const guardedDone = streamDone.catch((error) => {
    if (!plain.destroyed) plain.destroy(error as Error);
  });
  let lineBuffer = "";
  let header: { format?: string; version?: number } | null = null;
  let manifest: DumpManifest | null = null;
  const restoredCounts: Record<string, number> = {};
  const columnCache = new Map<string, { columnList: string; overriding: string }>();
  const restoreStartedAt = Date.now();
  let chunkCount = 0;

  const handleLine = async (tx: postgres.TransactionSql, line: string): Promise<void> => {
    if (!line.trim()) return;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (!header) {
      header = parsed as { format?: string; version?: number };
      if (header.format !== "chatmesh-dump" || header.version !== 1) {
        throw new Error("unsupported dump format");
      }
      return;
    }
    if (parsed._manifest) {
      manifest = parsed._manifest as DumpManifest;
      return;
    }
    const table = typeof parsed.table === "string" ? parsed.table : "";
    const rows = Array.isArray(parsed.rows)
      ? (parsed.rows as Record<string, unknown>[])
      : [];
    if (!table || !/^[a-z_][a-z0-9_]*$/.test(table)) {
      throw new Error("invalid table chunk in dump");
    }
    let meta = columnCache.get(table);
    if (!meta) {
      const columns = await tx<
        { column_name: string; is_generated: string; is_identity: string }[]
      >`
        select column_name, is_generated, is_identity
        from information_schema.columns
        where table_schema = 'public' and table_name = ${table}
        order by ordinal_position
      `;
      const insertable = columns.filter((column) => column.is_generated !== "ALWAYS");
      meta = {
        columnList: insertable
          .map((column) => `"${column.column_name.replace(/"/g, '""')}"`)
          .join(", "),
        overriding: insertable.some((column) => column.is_identity === "ALWAYS")
          ? "overriding system value "
          : "",
      };
      columnCache.set(table, meta);
    }
    if (rows.length > 0) {
      // One set-based insert per dump chunk. The previous row-by-row path did
      // one round trip per row, which is tens of minutes for a remote restore
      // target and exceeded the target's connection lifetime at ~13k rows.
      await tx.unsafe(
        `insert into "${table}" (${meta.columnList}) ${meta.overriding}select ${meta.columnList} from jsonb_populate_recordset(null::"${table}", $1::text::jsonb)`,
        [JSON.stringify(rows)],
      );
    }
    restoredCounts[table] = (restoredCounts[table] ?? 0) + rows.length;
    chunkCount += 1;
    if (process.env.RESTORE_PROGRESS === "1" && chunkCount % 25 === 0) {
      const doneRows = Object.values(restoredCounts).reduce((a, b) => a + b, 0);
      console.error(
        `restore progress: chunks=${chunkCount} rows=${doneRows} table=${table} elapsedMs=${Date.now() - restoreStartedAt}`,
      );
    }
  };

  try {
    await input.targetSql.begin(async (tx) => {
      await tx.unsafe("set local timezone = 'UTC'");
      if (input.truncateTarget) {
        const tables = await tx<{ tablename: string }[]>`
          select tablename from pg_tables where schemaname = 'public'
        `;
        if (tables.length > 0) {
          const list = tables
            .map((row) => `"${row.tablename.replace(/"/g, '""')}"`)
            .join(", ");
          await tx.unsafe(`truncate table ${list} cascade`);
        }
      }
      for await (const chunk of plain) {
        lineBuffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        let newline = lineBuffer.indexOf("\n");
        while (newline >= 0) {
          const line = lineBuffer.slice(0, newline);
          lineBuffer = lineBuffer.slice(newline + 1);
          await handleLine(tx as unknown as postgres.TransactionSql, line);
          newline = lineBuffer.indexOf("\n");
        }
      }
      if (lineBuffer.trim()) {
        await handleLine(tx as unknown as postgres.TransactionSql, lineBuffer);
        lineBuffer = "";
      }
    });
  } catch (error) {
    await guardedDone;
    throw new Error(
      `streaming restore failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await guardedDone;
  if (process.env.RESTORE_PROGRESS === "1") {
    const doneRows = Object.values(restoredCounts).reduce((a, b) => a + b, 0);
    console.error(
      `restore progress: done chunks=${chunkCount} rows=${doneRows} elapsedMs=${Date.now() - restoreStartedAt}`,
    );
  }
  if (!manifest) throw new Error("dump manifest missing");
  if ((manifest as DumpManifest).kind !== "daily") {
    throw new Error("restore requires a daily backup artifact");
  }
  return { manifest: manifest as DumpManifest, restoredCounts };
}
