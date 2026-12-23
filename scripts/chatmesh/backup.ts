/**
 * ChatMesh encrypted backups.
 *
 *   pnpm tsx scripts/chatmesh/backup.ts --kind=checkpoint   # 15-min manifest
 *   pnpm tsx scripts/chatmesh/backup.ts --kind=daily        # full encrypted dump
 *   pnpm tsx scripts/chatmesh/backup.ts --kind=daily --local-dir=.secrets/backups
 *
 * DATABASE_URL must be set or present in .env.local; override it explicitly
 * (DATABASE_URL=postgres://...) to target a non-default database. Artifacts go
 * to R2 (CHAT_BACKUP_PREFIX) unless --local-dir is given. A backup_runs row is
 * written to the source database. Daily retention: 7 daily + 4 weekly.
 * Checkpoints: rolling 48 hours.
 */
import { existsSync, readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import postgres from "postgres";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";
import {
  assertKeyWithinNamespace,
  isKeyWithinNamespace,
  resolveBackupNamespace,
} from "@/lib/chatmesh/backup/namespace";

loadChatmeshEnv();

import { backupEncryptionKey, encryptBackup } from "@/lib/chatmesh/backup/crypto";
import { computeMeshClientFromEnv } from "@/lib/chatmesh/computemesh/client";
import {
  offloadBackupChecksum,
  offloadRecoveryArtifact,
} from "@/lib/chatmesh/computemesh/offload";
import { writeFileSync } from "node:fs";
import { recordDbQuery, snapshotDbMetrics, withDbFeature } from "@/lib/db/metrics";
import {
  backupDateFromKey,
  selectCheckpointDeletions,
  selectDailyDeletions,
} from "@/lib/chatmesh/backup/retention";
import {
  LocalDirTarget,
  R2Target,
  assertBackupDiskSpace,
  buildCheckpointManifest,
  r2ConfigFromEnv,
  streamDailyBackup,
  type BackupTarget,
  type DumpManifest,
} from "./backup-lib";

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

function compactStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

async function main() {
  const databaseUrl = arg("database-url") ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  // backup.ts writes a backup_runs row into the source database, so validate
  // the target before creating a client or mutating anything.
  const guard = await assertDatabaseTarget({
    url: databaseUrl,
    operation: "backup",
  });
  const kind = (arg("kind") ?? "daily") as "checkpoint" | "daily";
  if (kind !== "checkpoint" && kind !== "daily") {
    throw new Error("--kind must be checkpoint or daily");
  }
  // Respect the NOVA adaptive memory controller: optional 15-minute
  // checkpoints are skipped while it asks for deferred background work. Daily
  // encrypted dumps still run because they are the durability copy.
  if (kind === "checkpoint" && arg("ignore-nova") !== "true") {
    const statusPath = process.env.NOVA_STATUS_PATH ?? "/run/nova-memory/status.json";
    if (existsSync(statusPath)) {
      try {
        const status = JSON.parse(readFileSync(statusPath, "utf8")) as {
          defer_optional_jobs?: boolean;
          reduce_new_workloads?: boolean;
        };
        if (status.defer_optional_jobs === true || status.reduce_new_workloads === true) {
          console.log(
            "checkpoint deferred: NOVA memory controller requested defer_optional_jobs/reduce_new_workloads",
          );
          process.exit(0);
        }
      } catch {
        // An unreadable status file must not block durability backups.
      }
    }
  }
  const localDir = arg("local-dir");
  const prune = arg("prune", "true") !== "false";
  const key = backupEncryptionKey();
  let prefix = (process.env.CHAT_BACKUP_PREFIX ?? "backups/chatmesh").replace(/\/$/, "");
  if (!localDir) {
    const namespace = resolveBackupNamespace({
      role: guard.classification.role,
      environment: process.env.CHATMESH_ENVIRONMENT,
      configuredPrefix: prefix,
      allowLegacyLaptopStaging: true,
    });
    prefix = namespace.prefix;
  }

  let target: BackupTarget;
  if (localDir) {
    target = new LocalDirTarget(localDir);
  } else {
    const config = r2ConfigFromEnv();
    if (!config) throw new Error("R2 is not configured and --local-dir was not given");
    target = new R2Target(config);
  }

  // Disk-space guard: never start a backup/dump when the target disk is under
  // the configured free-space reserve (protects the HDD from thrashing).
  const minFreeMb = Math.max(64, Number(process.env.BACKUP_MIN_FREE_MB ?? 512) || 512);
  try {
    const fsStats = await statfs(localDir ?? process.cwd());
    assertBackupDiskSpace(Number(fsStats.bavail) * Number(fsStats.bsize), minFreeMb);
  } catch (error) {
    if (String(error).includes("backup aborted")) throw error;
    // statfs unavailable on this platform: continue without the guard.
  }

  const sql = postgres(databaseUrl, {
    max: 1,
    connect_timeout: 15,
    idle_timeout: 5,
    debug: () => recordDbQuery(),
  });
  console.log(
    `backup target: ${guard.classification.role} fp=${guard.identity.fingerprint}`,
  );
  const startedAt = new Date();
  const day = startedAt.toISOString().slice(0, 10);
  const stamp = compactStamp(startedAt);
  const objectKey =
    kind === "daily"
      ? `${prefix}/daily/${day}/cwm-daily-${stamp}.cwm.enc`
      : `${prefix}/checkpoints/${day}/checkpoint-${stamp}.cwm.enc`;

  const [run] = await sql<{ id: string }[]>`
    insert into backup_runs (kind, status, started_at, object_key, manifest)
    values (${kind}, 'running', now(), ${objectKey}, '{}'::jsonb)
    returning id
  `;

  try {
    let manifest: DumpManifest;
    if (kind === "daily") {
      // True streaming pipeline: dump -> gzip -> chunked AES-256-GCM -> target.
      // Memory is bounded by one chunk (64 KiB ciphertext / 500-row dump chunk).
      const streamed = await streamDailyBackup({
        sql,
        target,
        objectKey,
        key,
        createdAt: startedAt,
        source: {
          host: guard.classification.urlIdentity.hostname,
          database: guard.identity.database,
          fingerprint: guard.identity.fingerprint,
          environment: guard.classification.role,
          objectPrefix: prefix,
          trigger: `cli:${kind}`,
        },
      });
      manifest = streamed.manifest;
      const gzipHash = streamed.gzipSha256;
      manifest = {
        ...manifest,
        watermarks: { ...(manifest.watermarks ?? {}), gzipSha256: gzipHash },
      };
      if (streamed.encryptedBytes < 20) throw new Error("encrypted artifact is empty");
      const verification = {
        encryptedSha256: streamed.encryptedSha256,
        gzipSha256: gzipHash,
        schemaVersion: manifest.schemaVersion ?? null,
        checksumTables: Object.keys(manifest.checksums).length,
        encryption: "AES-256-GCM-chunked-v2",
        streaming: true,
      };
      await sql`
        update backup_runs
        set status = 'ok', finished_at = now(), size_bytes = ${streamed.encryptedBytes},
            manifest = ${sql.json(manifest as unknown as postgres.JSONValue)},
            verification = ${sql.json(verification as unknown as postgres.JSONValue)},
            recoverable = true
        where id = ${run!.id}
      `;
      console.log(
        `${kind} ok: ${manifest.totalRows} rows, ${manifest.tables.length} tables, ` +
          `${streamed.encryptedBytes} bytes encrypted (streaming chunked), ${target.describe(objectKey)}`,
      );
    } else {
      manifest = await buildCheckpointManifest(sql, startedAt);
      const payload = Buffer.from(JSON.stringify(manifest), "utf8");
      const encrypted = encryptBackup(payload, key);
      // B100 optional ComputeMesh offload for checkpoint artifacts: checksum
      // verification and encrypted recovery-cache storage. Disabled by
      // default; failure falls back to local-only backup with no dependency.
      let computemesh: Record<string, unknown> | null = null;
      const offloadClient = computeMeshClientFromEnv();
      if (offloadClient) {
        const encryptedBytes = Buffer.from(encrypted);
        const checksum = await offloadBackupChecksum(encryptedBytes, {
          client: offloadClient,
        });
        const stored = await offloadRecoveryArtifact(encryptedBytes, {
          client: offloadClient,
        });
        computemesh = {
          checksum: checksum.used
            ? { used: true, taskId: checksum.taskId, totalMs: checksum.totalMs }
            : { used: false, reason: checksum.reason },
          recoveryStorage: stored.used
            ? {
                used: true,
                taskId: stored.taskId,
                totalMs: stored.totalMs,
                artifactId: stored.value.artifactId.slice(0, 16),
                reused: stored.value.reused,
                integrityVerified: stored.value.integrityVerified,
              }
            : { used: false, reason: stored.reason },
        };
        if (computemesh.checksum && (computemesh.checksum as { used?: boolean }).used) {
          console.log("checkpoint checksum verified via ComputeMesh");
        }
      }
      await target.put(objectKey, encrypted, "application/octet-stream");
      await sql`
        update backup_runs
        set status = 'ok', finished_at = now(), size_bytes = ${encrypted.byteLength},
            manifest = ${sql.json(manifest as unknown as postgres.JSONValue)},
            verification = ${sql.json({ checkpointManifest: true, schemaVersion: manifest.schemaVersion ?? null, ...(computemesh ? { computemesh } : {}) } as unknown as postgres.JSONValue)},
            recoverable = false
        where id = ${run!.id}
      `;
      console.log(
        `${kind} ok: ${manifest.totalRows} rows, ${Object.keys(manifest.checksums).length} critical checksums, ` +
          `${encrypted.byteLength} bytes encrypted, ${target.describe(objectKey)}`,
      );
    }

    if (prune) {
      if (kind === "daily") {
        const objects = await target.list(`${prefix}/daily/`);
        const artifacts = objects
          .map((item) => ({ key: item.key, date: backupDateFromKey(item.key) ?? "" }))
          .filter(
            (item) =>
              item.date.length === 10 && isKeyWithinNamespace(item.key, prefix, "daily"),
          );
        const deletions = selectDailyDeletions(artifacts, {
          dailyKeep: 7,
          weeklyKeep: 4,
        });
        for (const keyToDelete of deletions) {
          if (keyToDelete === objectKey) continue;
          assertKeyWithinNamespace(keyToDelete, prefix, "daily");
          await target.delete(keyToDelete);
        }
        console.log(
          `daily retention: kept ${artifacts.length - deletions.length}, pruned ${deletions.length}`,
        );
      } else {
        const objects = await target.list(`${prefix}/checkpoints/`);
        const deletions = selectCheckpointDeletions(
          objects.map((item) => ({
            key: item.key,
            date: "",
            uploadedAt: item.lastModified,
          })),
          startedAt,
          48,
        );
        for (const keyToDelete of deletions) {
          await target.delete(keyToDelete);
        }
        console.log(
          `checkpoint retention: kept ${objects.length - deletions.length}, pruned ${deletions.length}`,
        );
      }
    }
    await sql.end();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await sql`
        update backup_runs
        set status = 'failed', finished_at = now(), error = ${message.slice(0, 500)}
        where id = ${run!.id}
      `;
    } catch {
      // source DB may be the failing component
    }
    await sql.end({ timeout: 3 }).catch(() => undefined);
    throw error;
  }
}

withDbFeature("backup", main)
  .then(() => {
    if (process.env.CHATMESH_METRICS_OUT) {
      writeFileSync(
        process.env.CHATMESH_METRICS_OUT,
        JSON.stringify(snapshotDbMetrics(), null, 2),
      );
    }
  })
  .catch((error) => {
    console.error("backup failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
