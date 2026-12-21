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
import { createGzip, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type postgres from "postgres";
import { AwsClient } from "aws4fetch";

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
  totalRows: number;
  encryption: "AES-256-GCM";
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
             md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as hash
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
  const streams = await chunkedRows(sql, async (tx) => {
    const rows = await tx<
      {
        streams: string;
        max_sequence: string;
        min_sequence: string;
        total_messages: string;
      }[]
    >`
      select
        (select count(*) from conversation_streams)::text as streams,
        (select coalesce(max(last_sequence), 0) from conversation_streams)::text as max_sequence,
        (select coalesce(min(min_replay_sequence), 0) from conversation_streams)::text as min_sequence,
        (select count(*) from messages)::text as total_messages
    `;
    return rows[0]!;
  });
  const deletion = await chunkedRows(sql, async (tx) => {
    const rows = await tx<{ total: string; pending: string }[]>`
      select count(*)::text as total,
             count(*) filter (where status <> 'done')::text as pending
      from deletion_jobs
    `;
    return rows[0]!;
  });
  return {
    conversationStreams: Number(streams.streams),
    maxLastSequence: Number(streams.max_sequence),
    minReplaySequence: Number(streams.min_sequence),
    messages: Number(streams.total_messages),
    deletionJobs: Number(deletion.total),
    deletionJobsPending: Number(deletion.pending),
  };
}

/** Builds a consistency manifest (used directly for 15-minute checkpoints). */
export async function buildCheckpointManifest(
  sql: Sql,
  createdAt = new Date(),
): Promise<DumpManifest> {
  const tables = await orderTablesByDependency(sql, await listTables(sql));
  const counts = await chunkedRows(sql, async (tx) => {
    const out: DumpTable[] = [];
    for (const table of tables) {
      const rows = await tx<
        { count: string }[]
      >`select count(*)::text as count from ${tx(table)}`;
      out.push({ name: table, rows: Number(rows[0]!.count) });
    }
    return out;
  });
  const checksums: Record<string, string> = {};
  for (const table of CRITICAL_TABLES) {
    if (!tables.includes(table)) continue;
    checksums[table] = (await computeTableChecksum(sql, table)).checksum;
  }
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
          select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as hash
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
