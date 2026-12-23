/**
 * Cloud-only authoritative backup runner used by `/api/chatmesh/tasks`.
 *
 * Uses the same streaming dump/encryption/R2/retention primitives as the CLI
 * (scripts/chatmesh/backup-lib.ts) but runs entirely inside the cloud staging
 * app without NOVA or the laptop. Writes under CHAT_BACKUP_PREFIX (default
 * `backups/chatmesh`, the authoritative main prefix) and records source
 * identity in the manifest.
 */
import postgres from "postgres";
import { backupEncryptionKey } from "@/lib/chatmesh/backup/crypto";
import {
  R2Target,
  r2ConfigFromEnv,
  streamDailyBackup,
  type DumpManifest,
} from "@/scripts/chatmesh/backup-lib";
import { backupDateFromKey, selectDailyDeletions } from "@/lib/chatmesh/backup/retention";
import {
  assertDatabaseTarget,
  classifyDatabaseTarget,
} from "@/lib/chatmesh/safety/database-identity";

export type CloudBackupResult = {
  ok: true;
  kind: "daily" | "checkpoint";
  objectKey: string;
  prefix: string;
  bucket: string | null;
  sizeBytes: number;
  encryptedSha256: string | null;
  gzipSha256: string | null;
  rows: number;
  tables: number;
  schemaVersion: number | null;
  source: DumpManifest["source"];
  retention: { kept: number; pruned: number } | null;
  finishedAt: string;
};

function compactStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

export async function runCloudBackup(
  options: { kind?: "daily" | "checkpoint"; trigger?: string } = {},
): Promise<CloudBackupResult> {
  const kind = options.kind ?? "daily";
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for cloud backup");
  const guard = await assertDatabaseTarget({
    url: databaseUrl,
    operation: `cloud-backup-${kind}`,
  });
  if (guard.classification.role !== "staging") {
    throw new Error(
      `cloud_backup_requires_staging_target:got=${guard.classification.role}`,
    );
  }
  const config = r2ConfigFromEnv();
  if (!config) throw new Error("R2 is not configured for cloud backup");
  const prefix = (process.env.CHAT_BACKUP_PREFIX ?? "backups/chatmesh").replace(
    /\/$/,
    "",
  );
  const target = new R2Target(config);
  const key = backupEncryptionKey();
  const sql = postgres(databaseUrl, {
    max: 1,
    connect_timeout: 15,
    idle_timeout: 5,
  });
  const startedAt = new Date();
  const day = startedAt.toISOString().slice(0, 10);
  const stamp = compactStamp(startedAt);
  const objectKey =
    kind === "daily"
      ? `${prefix}/daily/${day}/cwm-daily-${stamp}.cwm.enc`
      : `${prefix}/checkpoints/${day}/checkpoint-${stamp}.cwm.enc`;
  const source: DumpManifest["source"] = {
    host: guard.classification.urlIdentity.hostname,
    database: guard.identity.database,
    fingerprint: guard.identity.fingerprint,
    environment: guard.classification.role,
    objectPrefix: prefix,
    trigger: options.trigger ?? "cloud-task",
  };

  const [run] = await sql<{ id: string }[]>`
    insert into backup_runs (kind, status, started_at, object_key, manifest)
    values (${kind}, 'running', now(), ${objectKey}, '{}'::jsonb)
    returning id
  `;

  try {
    if (kind !== "daily") {
      throw new Error("cloud_backup_only_supports_daily");
    }
    const streamed = await streamDailyBackup({
      sql,
      target,
      objectKey,
      key,
      createdAt: startedAt,
      source,
    });
    const manifest: DumpManifest = {
      ...streamed.manifest,
      watermarks: {
        ...(streamed.manifest.watermarks ?? {}),
        gzipSha256: streamed.gzipSha256,
      },
    };
    if (streamed.encryptedBytes < 20) {
      throw new Error("encrypted artifact is empty");
    }
    const verification = {
      encryptedSha256: streamed.encryptedSha256,
      gzipSha256: streamed.gzipSha256,
      schemaVersion: manifest.schemaVersion ?? null,
      checksumTables: Object.keys(manifest.checksums).length,
      encryption: "AES-256-GCM-chunked-v2",
      streaming: true,
      source,
    };
    await sql`
      update backup_runs
      set status = 'ok', finished_at = now(), size_bytes = ${streamed.encryptedBytes},
          manifest = ${sql.json(manifest as unknown as postgres.JSONValue)},
          verification = ${sql.json(verification as unknown as postgres.JSONValue)},
          recoverable = true
      where id = ${run!.id}
    `;

    let retention: { kept: number; pruned: number } | null = null;
    if (process.env.CHAT_BACKUP_PRUNE !== "false") {
      const objects = await target.list(`${prefix}/daily/`);
      const artifacts = objects
        .map((item) => ({ key: item.key, date: backupDateFromKey(item.key) ?? "" }))
        .filter((item) => item.date.length === 10);
      const deletions = selectDailyDeletions(artifacts, {
        dailyKeep: 7,
        weeklyKeep: 4,
      });
      for (const keyToDelete of deletions) await target.delete(keyToDelete);
      retention = {
        kept: artifacts.length - deletions.length,
        pruned: deletions.length,
      };
    }

    return {
      ok: true,
      kind,
      objectKey,
      prefix,
      bucket: config.bucket,
      sizeBytes: streamed.encryptedBytes,
      encryptedSha256: streamed.encryptedSha256,
      gzipSha256: streamed.gzipSha256,
      rows: manifest.totalRows,
      tables: manifest.tables.length,
      schemaVersion: manifest.schemaVersion ?? null,
      source,
      retention,
      finishedAt: new Date().toISOString(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await sql`
      update backup_runs
      set status = 'failed', finished_at = now(), error = ${message.slice(0, 500)}
      where id = ${run!.id}
    `.catch(() => undefined);
    throw error;
  } finally {
    await sql.end({ timeout: 3 }).catch(() => undefined);
  }
}

export type BackupFreshness = {
  ok: boolean;
  alert: string | null;
  latestDailyKey: string | null;
  latestDailyDate: string | null;
  latestDailyAgeHours: number | null;
  maxAgeHours: number;
  expectedPrefix: string;
  latestBackupRun: {
    id: string;
    kind: string;
    status: string;
    objectKey: string | null;
    finishedAt: string | null;
    recoverable: boolean | null;
  } | null;
  checkedAt: string;
};

/** Checks the authoritative main daily prefix for freshness and manifest source. */
export async function checkAuthoritativeBackupFreshness(
  options: {
    maxAgeHours?: number;
  } = {},
): Promise<BackupFreshness> {
  const maxAgeHours = options.maxAgeHours ?? 26;
  const expectedPrefix = (process.env.CHAT_BACKUP_PREFIX ?? "backups/chatmesh").replace(
    /\/$/,
    "",
  );
  const config = r2ConfigFromEnv();
  const checkedAt = new Date();
  let latestDailyKey: string | null = null;
  let latestDailyDate: string | null = null;
  let latestDailyAgeHours: number | null = null;
  const alerts: string[] = [];
  if (!config) {
    alerts.push("r2_not_configured");
  } else {
    const target = new R2Target(config);
    const objects = await target.list(`${expectedPrefix}/daily/`);
    const daily = objects
      .map((item) => ({
        key: item.key,
        date: backupDateFromKey(item.key) ?? "",
        lastModified: item.lastModified,
      }))
      .filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item.date))
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    latestDailyKey = daily[0]?.key ?? null;
    latestDailyDate = daily[0]?.date ?? null;
    if (daily[0]) {
      const stamp = daily[0].lastModified ?? new Date(`${daily[0].date}T23:59:59Z`);
      latestDailyAgeHours =
        Math.round(((checkedAt.getTime() - stamp.getTime()) / 3_600_000) * 10) / 10;
      if (latestDailyAgeHours > maxAgeHours) {
        alerts.push(`stale_daily_backup:${latestDailyAgeHours}h>${maxAgeHours}h`);
      }
    } else {
      alerts.push("no_daily_backup_under_authoritative_prefix");
    }
  }

  let latestBackupRun: BackupFreshness["latestBackupRun"] = null;
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    const classification = classifyDatabaseTarget(databaseUrl);
    if (classification.role === "staging" || classification.role === "loopback") {
      const sql = postgres(databaseUrl, { max: 1, connect_timeout: 8, idle_timeout: 2 });
      try {
        const rows = await sql<
          {
            id: string;
            kind: string;
            status: string;
            object_key: string | null;
            finished_at: string | null;
            recoverable: boolean | null;
          }[]
        >`
          select id, kind, status, object_key, finished_at::text as finished_at, recoverable
          from backup_runs
          where kind = 'daily'
          order by started_at desc
          limit 1
        `;
        const row = rows[0];
        if (row) {
          latestBackupRun = {
            id: row.id,
            kind: row.kind,
            status: row.status,
            objectKey: row.object_key,
            finishedAt: row.finished_at,
            recoverable: row.recoverable,
          };
          if (row.status !== "ok") alerts.push(`latest_backup_run_status:${row.status}`);
          if (row.object_key && !row.object_key.startsWith(`${expectedPrefix}/daily/`)) {
            alerts.push("latest_backup_run_wrong_prefix");
          }
          if (
            latestDailyKey &&
            row.object_key &&
            row.object_key !== latestDailyKey &&
            latestDailyKey > row.object_key
          ) {
            alerts.push("r2_object_newer_than_backup_runs_row");
          }
        } else {
          alerts.push("no_backup_runs_row");
        }
      } catch (error) {
        alerts.push(
          `backup_runs_query_failed:${error instanceof Error ? error.message.slice(0, 80) : "unknown"}`,
        );
      } finally {
        await sql.end({ timeout: 2 }).catch(() => undefined);
      }
    }
  }

  return {
    ok: alerts.length === 0,
    alert: alerts.length > 0 ? alerts.join("; ") : null,
    latestDailyKey,
    latestDailyDate,
    latestDailyAgeHours,
    maxAgeHours,
    expectedPrefix,
    latestBackupRun,
    checkedAt: checkedAt.toISOString(),
  };
}
