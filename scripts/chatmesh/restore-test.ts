/**
 * Restore drill for ChatMesh backups.
 *
 *   pnpm tsx scripts/chatmesh/restore-test.ts --file=.secrets/backups/<key>
 *   pnpm tsx scripts/chatmesh/restore-test.ts --from-r2 --database=chatmesh_restore_test
 *
 * Restores into a FRESH local database (never the production database):
 * drops/creates the target database, runs drizzle migrations against it,
 * decrypts + decompresses the artifact, inserts every table in FK order,
 * verifies row counts and that deletion/revocation records survived, then
 * writes a `restore_test` row into backup_runs of the source database.
 *
 * The target server must be a loopback Postgres (safety guard).
 */
import { createReadStream } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import postgres from "postgres";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import {
  backupEncryptionKey,
  decryptBackup,
  isStreamingEnvelope,
} from "@/lib/chatmesh/backup/crypto";
import { applyMigrationsToUrl } from "@/lib/chatmesh/dbmesh/adapters";
import {
  PRESERVED_RECORD_TABLES,
  R2Target,
  parseDump,
  r2ConfigFromEnv,
  collectSchemaVersion,
  isSchemaCompatible,
  restoreEncryptedStream,
  restoreParsedDump,
  verifyRestoredCounts,
  verifyRestoredIntegrity,
  type DumpManifest,
} from "./backup-lib";

/** Splits a stream into its first N bytes and a stream of the remainder. */
async function peekStream(
  stream: Readable,
  bytes: number,
): Promise<{ head: Buffer; rest: Readable }> {
  const iterator = stream[Symbol.asyncIterator]();
  const kept: Buffer[] = [];
  let keptBytes = 0;
  let done = false;
  while (keptBytes < bytes && !done) {
    const next = await iterator.next();
    if (next.done) {
      done = true;
      break;
    }
    const chunk = Buffer.isBuffer(next.value)
      ? next.value
      : Buffer.from(next.value as string);
    kept.push(chunk);
    keptBytes += chunk.length;
  }
  const merged = Buffer.concat(kept);
  const head = merged.subarray(0, bytes);
  const leftover = merged.subarray(bytes);
  const rest = Readable.from(
    (async function* () {
      if (leftover.length > 0) yield leftover;
      if (!done) {
        for (;;) {
          const next = await iterator.next();
          if (next.done) break;
          yield next.value;
        }
      }
    })(),
  );
  return { head, rest };
}

function arg(name: string, fallback: string | null = null): string | null {
  const prefix = `--${name}=`;
  const hit = process.argv.find((value) => value.startsWith(prefix));
  if (hit) return hit.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) {
    const next = process.argv[index + 1];
    if (next && !next.startsWith("--")) return next;
    return "true";
  }
  return fallback;
}

function assertLoopback(url: URL): void {
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)) {
    throw new Error("restore-test refuses to run against a non-loopback database");
  }
}

async function main() {
  const sourceUrlRaw = arg("database-url") ?? process.env.DATABASE_URL;
  if (!sourceUrlRaw) throw new Error("DATABASE_URL (source) is required");
  const sourceUrl = new URL(sourceUrlRaw);
  assertLoopback(sourceUrl);

  const targetDb = (arg("database") ?? "cwm_restore").replace(/[^a-zA-Z0-9_]/g, "");
  if (!targetDb || targetDb === sourceUrl.pathname.replace(/^\//, "")) {
    throw new Error("restore target database must differ from the source database");
  }
  const adminUrl = new URL(sourceUrl.toString());
  adminUrl.pathname = "/postgres";
  const targetUrl = new URL(sourceUrl.toString());
  targetUrl.pathname = `/${targetDb}`;
  const targetUrlRaw = targetUrl.toString();
  await assertDatabaseTarget({
    url: sourceUrlRaw,
    operation: "restore-test",
  });
  // The fresh restore target does not exist yet: validate the server live via
  // the admin database and validate the target URL by classification only.
  await assertDatabaseTarget({
    url: adminUrl.toString(),
    operation: "restore-test",
  });
  await assertDatabaseTarget({
    url: targetUrlRaw,
    operation: "restore-test",
    connect: false,
  });

  const key = backupEncryptionKey();

  // Locate the encrypted artifact: local file, --from-r2 (latest daily), or R2 key.
  // New artifacts use the CWM2 streaming envelope (bounded memory); CWM1
  // artifacts are still restorable through the legacy buffered path.
  let encryptedStream: Readable | null = null;
  let encryptedBuffer: Buffer | null = null;
  let artifactLabel: string;
  const file = arg("file");
  const r2Key = arg("r2-key");
  if (file) {
    const handle = await open(file, "r");
    const head = Buffer.alloc(4);
    const read = await handle.read(head, 0, 4, 0);
    await handle.close();
    artifactLabel = file;
    if (read.bytesRead >= 4 && isStreamingEnvelope(head)) {
      encryptedStream = createReadStream(file);
    } else {
      encryptedBuffer = await readFile(file);
    }
  } else {
    const prefix = (process.env.CHAT_BACKUP_PREFIX ?? "backups/chatmesh").replace(
      /\/$/,
      "",
    );
    const config = r2ConfigFromEnv();
    if (!config) throw new Error("R2 is not configured");
    const target = new R2Target(config);
    let chosenKey = r2Key;
    if (!chosenKey) {
      const objects = await target.list(`${prefix}/daily/`);
      objects.sort((a, b) => b.key.localeCompare(a.key));
      chosenKey = objects[0]?.key ?? null;
    }
    if (!chosenKey) throw new Error("no daily backup found in R2");
    artifactLabel = target.describe(chosenKey);
    const rawStream = await target.getStream?.(chosenKey);
    if (rawStream) {
      const peeked = await peekStream(rawStream, 4);
      if (isStreamingEnvelope(peeked.head)) {
        // peekStream consumed the magic prefix; feed it back before the rest or
        // the decryptor sees a corrupt envelope.
        encryptedStream = Readable.from(
          (async function* () {
            yield peeked.head;
            for await (const chunk of peeked.rest) yield chunk;
          })(),
        );
      } else {
        const chunks: Buffer[] = [peeked.head];
        for await (const chunk of peeked.rest) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        encryptedBuffer = Buffer.concat(chunks);
      }
    } else {
      const body = await target.get(chosenKey);
      if (!body) throw new Error(`backup object not found: ${chosenKey}`);
      encryptedBuffer = body;
    }
  }

  // Recreate the target database.
  const admin = postgres(adminUrl.toString(), { max: 1 });
  await admin.unsafe(`drop database if exists "${targetDb}" with (force)`);
  await admin.unsafe(`create database "${targetDb}"`);
  await admin.end();

  // Apply migrations to the fresh database.
  await applyMigrationsToUrl(targetUrlRaw);

  const target = postgres(targetUrlRaw, { max: 1, connect_timeout: 15 });
  const startedAt = new Date();
  let manifest: DumpManifest;
  let restoredCounts: Record<string, number>;
  if (encryptedStream) {
    const restored = await restoreEncryptedStream({
      encrypted: encryptedStream,
      key,
      targetSql: target,
      truncateTarget: true,
    });
    manifest = restored.manifest;
    restoredCounts = restored.restoredCounts;
  } else {
    const encrypted = encryptedBuffer!;
    const gzipped = decryptBackup(encrypted, key);
    // Checkpoints are manifests only; the restore drill needs a daily dump.
    let parsed: ReturnType<typeof parseDump>;
    try {
      parsed = parseDump(gzipped);
    } catch (error) {
      const text = gzipped.toString("utf8");
      throw new Error(
        `artifact is not a daily dump (${error instanceof Error ? error.message : "parse error"}). ` +
          (text.includes('"checkpoint"')
            ? "This is a checkpoint manifest; pass a daily backup."
            : ""),
      );
    }
    manifest = parsed.manifest;
    if (manifest.kind !== "daily")
      throw new Error("restore-test requires a daily backup artifact");
    restoredCounts = await restoreParsedDump(target, parsed);
  }
  const verification = await verifyRestoredCounts(target, manifest);
  // Counts alone can pass with corrupted content: verify critical-table
  // checksums and schema compatibility against the manifest as well.
  const integrity = await verifyRestoredIntegrity(target, manifest);
  const targetSchemaVersion = await collectSchemaVersion(target);
  const schemaCompatible = isSchemaCompatible(
    manifest.schemaVersion,
    targetSchemaVersion,
  );

  // Preserved records: deletion/revocation tables must match the manifest count.
  const preserved: Record<string, { expected: number; actual: number }> = {};
  let preservedOk = true;
  for (const table of PRESERVED_RECORD_TABLES) {
    const entry = manifest.tables.find((item) => item.name === table);
    if (!entry) continue;
    const actual = restoredCounts[table] ?? 0;
    preserved[table] = { expected: entry.rows, actual };
    if (actual !== entry.rows) preservedOk = false;
  }
  await target.end();

  const status =
    verification.ok && preservedOk && integrity.ok && schemaCompatible ? "ok" : "failed";
  const report = {
    sourceArtifact: artifactLabel,
    targetDatabase: targetDb,
    manifestCreatedAt: manifest.createdAt,
    restoredTables: Object.keys(restoredCounts).length,
    restoredRows: Object.values(restoredCounts).reduce((sum, value) => sum + value, 0),
    countVerification: verification,
    integrityVerification: integrity,
    schemaVersion: {
      manifest: manifest.schemaVersion ?? null,
      restored: targetSchemaVersion,
      compatible: schemaCompatible,
    },
    preservedDeletionRevocationRecords: preserved,
    preservedOk,
    checkedAt: new Date().toISOString(),
  };

  const source = postgres(sourceUrlRaw, { max: 1 });
  await source`
    insert into backup_runs (kind, status, started_at, finished_at, manifest, error)
    values (
      'restore_test',
      ${status},
      ${startedAt.toISOString()},
      now(),
      ${source.json(report as unknown as postgres.JSONValue)},
      ${status === "ok" ? null : JSON.stringify(verification.mismatches).slice(0, 500)}
    )
  `;
  await source.end();

  console.log(
    `restore-test ${status}: ${report.restoredRows} rows across ${report.restoredTables} tables`,
  );
  console.log(`count mismatches: ${verification.mismatches.length}`);
  console.log(
    `checksum verification: ${integrity.ok ? "ok" : "mismatch"} (${Object.keys(integrity.checksums).length} critical tables)`,
  );
  console.log(
    `preserved deletion/revocation records: ${Object.entries(preserved)
      .map(([table, counts]) => `${table}=${counts.actual}`)
      .join(", ")}`,
  );
  if (status !== "ok") {
    console.error(JSON.stringify(report, null, 2));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("restore-test failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
