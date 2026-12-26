/**
 * Cloud-only authoritative cluster backup runner (B94/B95/B98).
 *
 * Dumps the control database plus every authoritative chat-store node
 * (writers/canonical nodes referenced by database_placements), using separate
 * repeatable-read snapshots, AES-256-GCM streaming encryption and R2 storage.
 * The control artifact carries the cluster map (fingerprints, writer epochs,
 * placement states, replication checkpoints and per-node artifact checksums).
 *
 * Writes are pinned to the isolated cloud-staging namespace and never touch
 * production/NOVA prefixes. Node artifacts are bounded and resumable: if the
 * function time budget is reached between nodes, the run is marked partial and
 * the next invocation reuses already verified node artifacts.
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
import { resolveClusterNodeUrl } from "./node-url";
import {
  assertKeyWithinNamespace,
  isKeyWithinNamespace,
  namespaceFromPrefix,
  resolveBackupNamespace,
  sourceMatchesDestination,
} from "./namespace";

export type ClusterNodeArtifact = {
  nodeId: string;
  name: string;
  role: "authoritative-chat-store";
  host: string;
  database: string;
  fingerprint: string;
  environment: string;
  artifactKey: string;
  artifactSha256: string;
  gzipSha256: string;
  sizeBytes: number;
  rows: number;
  tables: number;
  schemaVersion: number | null;
  checksums: number;
  writerEpochs: Array<{
    partitionKey: string;
    epoch: number;
    migrationState: string;
    replicationState: string;
  }>;
  watermarks: Record<string, unknown> | null;
  durationMs: number;
};

export type CloudBackupResult = {
  ok: boolean;
  partial?: boolean;
  kind: "daily" | "checkpoint";
  objectKey: string | null;
  prefix: string;
  bucket: string | null;
  sizeBytes: number;
  encryptedSha256: string | null;
  gzipSha256: string | null;
  rows: number;
  tables: number;
  schemaVersion: number | null;
  source: DumpManifest["source"];
  cluster: Record<string, unknown> | null;
  retention: { kept: number; pruned: number } | null;
  timings: Record<string, number>;
  pendingNodes?: string[];
  finishedAt: string;
};

type ProgressNode = ClusterNodeArtifact;
type Progress = {
  day: string;
  startedAt: string;
  nodes: Record<string, ProgressNode>;
};

type PlacementRow = {
  partition_key: string;
  writer_node_id: string | null;
  canonical_node_id: string | null;
  ownership_epoch: string | number;
  route_epoch: string | number | null;
  version: string | number | null;
  migration_state: string;
  replication_state: string;
  authority_valid_until: Date | string | null;
  writer_name: string | null;
  canonical_name: string | null;
};

type RegistryRow = {
  id: string;
  name: string;
  config: Record<string, unknown> | null;
  secret_ref: string | null;
  endpoint: string | null;
  version: number | string;
  state: string;
  owner_approved: boolean;
};

type FenceRow = {
  partition_key: string;
  active_epoch: string | number;
  previous_epoch: string | number | null;
  fenced_at: Date | string | null;
  fenced_by: string | null;
  fencing_token: string | null;
  authority_valid_until: Date | string | null;
  updated_at: Date | string | null;
};

type ReplicationRow = {
  partition_key: string;
  target_node_id: string;
  writer_node_id: string;
  writer_epoch: string | number;
  last_change_id: string | number;
  last_change_xid: string | number | null;
  updated_at: Date | string | null;
};

function compactStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function resolveNodeUrl(row: RegistryRow): string | null {
  return resolveClusterNodeUrl({
    id: row.id,
    name: row.name,
    config: row.config,
    secret_ref: row.secret_ref,
    endpoint: row.endpoint,
  });
}

async function artifactExists(
  target: R2Target,
  prefix: string,
  day: string,
  key: string,
): Promise<boolean> {
  const objects = await target.list(`${prefix}/daily/${day}/nodes/`);
  return objects.some((item) => item.key === key);
}

/**
 * Cloud backup namespace is fixed to cloud-staging. Production and NOVA
 * prefixes are rejected before any connection or R2 mutation.
 */
export function cloudBackupNamespace(): { prefix: string; namespace: string } {
  const resolved = resolveBackupNamespace({
    role: "staging",
    environment: process.env.CHATMESH_ENVIRONMENT ?? "staging",
    configuredPrefix: process.env.CHAT_BACKUP_PREFIX,
  });
  if (resolved.namespace !== "cloud-staging") {
    throw new Error(
      `cloud_backup_requires_cloud-staging_namespace:got=${resolved.namespace}`,
    );
  }
  return { prefix: resolved.prefix, namespace: resolved.namespace };
}

export async function runCloudBackup(
  options: { kind?: "daily" | "checkpoint"; trigger?: string } = {},
): Promise<CloudBackupResult> {
  const timings: Record<string, number> = {};
  const runStarted = performance.now();
  const kind = options.kind ?? "daily";
  if (kind !== "daily") throw new Error("cloud_backup_only_supports_daily");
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
  const { prefix } = cloudBackupNamespace();
  const config = r2ConfigFromEnv();
  if (!config) throw new Error("R2 is not configured for cloud backup");
  const target = new R2Target(config);
  const key = backupEncryptionKey();
  const sql = postgres(databaseUrl, {
    max: 1,
    connect_timeout: 15,
    idle_timeout: 5,
    prepare: false,
    fetch_types: false,
  });
  const startedAt = new Date();
  const day = startedAt.toISOString().slice(0, 10);
  const stamp = compactStamp(startedAt);
  const controlKey = `${prefix}/daily/${day}/cwm-daily-${stamp}.cwm.enc`;
  const source: DumpManifest["source"] = {
    host: guard.classification.urlIdentity.hostname,
    database: guard.identity.database,
    fingerprint: guard.identity.fingerprint,
    environment: guard.classification.role,
    objectPrefix: prefix,
    trigger: options.trigger ?? "cloud-task",
  };
  const maxDurationMs = Math.max(
    15_000,
    Math.min(55_000, Number(process.env.CLOUD_BACKUP_MAX_MS ?? 48_000) || 48_000),
  );
  const maxNodes = Math.max(
    1,
    Math.min(8, Number(process.env.CLOUD_BACKUP_MAX_NODES ?? 4) || 4),
  );

  let runId: string | null = null;
  let progress: Progress | null = null;
  try {
    const connectStarted = performance.now();
    await sql`select 1`;
    timings.connectMs = roundMs(performance.now() - connectStarted);

    // Resume a partial run from the last 2 hours, reusing verified node artifacts.
    const [existingPartial] = await sql<
      { id: string; manifest: { progress?: Progress } | null }[]
    >`
      select id, manifest from backup_runs
      where kind = 'daily' and status = 'partial'
        and started_at > now() - interval '2 hours'
      order by started_at desc limit 1
    `;
    if (existingPartial?.manifest?.progress) {
      progress = existingPartial.manifest.progress;
      runId = existingPartial.id;
      await sql`
        update backup_runs
        set status = 'running', started_at = now(), finished_at = null, error = null
        where id = ${runId}
      `;
    } else {
      progress = { day, startedAt: startedAt.toISOString(), nodes: {} };
      const [run] = await sql<{ id: string }[]>`
        insert into backup_runs (kind, status, started_at, object_key, manifest)
        values (${kind}, 'running', now(), ${controlKey}, '{}'::jsonb)
        returning id
      `;
      runId = run!.id;
    }
    if (progress.day !== day)
      progress = { day, startedAt: startedAt.toISOString(), nodes: {} };
    if (!runId) throw new Error("backup_run_insert_failed");

    // Capture control-plane placement, registry, fence and replication state.
    const placements = await sql<PlacementRow[]>`
      select p.partition_key, p.writer_node_id, p.canonical_node_id,
             p.ownership_epoch, p.route_epoch, p.version,
             p.migration_state, p.replication_state, p.authority_valid_until,
             w.name as writer_name, c.name as canonical_name
      from database_placements p
      left join provider_nodes w on w.id = p.writer_node_id
      left join provider_nodes c on c.id = p.canonical_node_id
      order by p.partition_key
    `;
    const registry = await sql<RegistryRow[]>`
      select id, name, config, secret_ref, endpoint, version, state, owner_approved
      from provider_nodes
      where roles @> '["chat-store"]'::jsonb
      order by name
    `;
    const fences = await sql<FenceRow[]>`
      select partition_key, active_epoch, previous_epoch, fenced_at, fenced_by,
             fencing_token, authority_valid_until, updated_at
      from writer_fences
      order by partition_key
    `.catch(() => [] as FenceRow[]);
    const replication = await sql<ReplicationRow[]>`
      select partition_key, target_node_id, writer_node_id, writer_epoch,
             last_change_id, last_change_xid, updated_at
      from partition_replication_state
      order by partition_key, target_node_id
    `.catch(() => [] as ReplicationRow[]);

    const registryById = new Map(registry.map((row) => [row.id, row]));
    const authoritativeIds = [
      ...new Set(
        placements
          .flatMap((p) => [p.writer_node_id, p.canonical_node_id])
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const nodeRows = authoritativeIds.map((id) => {
      const row = registryById.get(id);
      if (!row) throw new Error(`cluster_backup_authoritative_node_unregistered:${id}`);
      return row;
    });
    if (nodeRows.length > maxNodes) {
      throw new Error(
        `cluster_backup_node_limit_exceeded:${nodeRows.length}>${maxNodes}`,
      );
    }

    // Reuse only artifacts that still exist in the exact namespace.
    for (const [nodeId, node] of Object.entries(progress.nodes)) {
      if (!isKeyWithinNamespace(node.artifactKey, prefix, "daily")) {
        delete progress.nodes[nodeId];
        continue;
      }
      const exists = await artifactExists(target, prefix, day, node.artifactKey);
      if (!exists) delete progress.nodes[nodeId];
    }

    const pendingNodes = nodeRows.filter((row) => !progress!.nodes[row.id]);
    for (let index = 0; index < pendingNodes.length; index += 1) {
      const elapsed = performance.now() - runStarted;
      if (elapsed >= maxDurationMs) {
        const remaining = pendingNodes.slice(index).map((row) => row.name);
        const partialManifest = { progress };
        await sql`
          update backup_runs
          set status = 'partial', finished_at = now(), error = ${`resumable_budget_exhausted:pending=${remaining.join(",")}`},
              manifest = ${sql.json(partialManifest as unknown as postgres.JSONValue)}
          where id = ${runId}
        `;
        timings.totalMs = roundMs(performance.now() - runStarted);
        return {
          ok: false,
          partial: true,
          kind,
          objectKey: null,
          prefix,
          bucket: config.bucket,
          sizeBytes: 0,
          encryptedSha256: null,
          gzipSha256: null,
          rows: 0,
          tables: 0,
          schemaVersion: null,
          source,
          cluster: null,
          retention: null,
          timings,
          pendingNodes: remaining,
          finishedAt: new Date().toISOString(),
        };
      }

      const row = pendingNodes[index]!;
      const url = resolveNodeUrl(row);
      if (!url) throw new Error(`cluster_backup_node_url_missing:${row.name}`);
      const nodeGuard = await assertDatabaseTarget({
        url,
        operation: `cloud-backup-node-${row.name}`,
      });
      if (!["staging", "loopback"].includes(nodeGuard.classification.role)) {
        throw new Error(
          `cluster_backup_node_target_not_staging:${row.name}:${nodeGuard.classification.role}`,
        );
      }
      const nodeSql = postgres(url, {
        max: 1,
        connect_timeout: 15,
        idle_timeout: 5,
        prepare: false,
        fetch_types: false,
      });
      const nodeStarted = performance.now();
      try {
        await nodeSql`select 1`;
        const nodeKey = `${prefix}/daily/${day}/nodes/${row.name}-${stamp}.cwm.enc`;
        const writerEpochs = placements
          .filter((p) => p.writer_node_id === row.id || p.canonical_node_id === row.id)
          .map((p) => ({
            partitionKey: p.partition_key,
            epoch: Number(p.ownership_epoch),
            migrationState: p.migration_state,
            replicationState: p.replication_state,
          }));
        const streamed = await streamDailyBackup({
          sql: nodeSql,
          target,
          objectKey: nodeKey,
          key,
          createdAt: startedAt,
          source: {
            host: nodeGuard.classification.urlIdentity.hostname,
            database: nodeGuard.identity.database,
            fingerprint: nodeGuard.identity.fingerprint,
            environment: nodeGuard.classification.role,
            objectPrefix: prefix,
            trigger: `cloud-task:${kind}:node:${row.name}`,
          },
          extraManifest: {
            clusterNode: {
              nodeId: row.id,
              name: row.name,
              role: "authoritative-chat-store",
              writerEpochs,
            },
          },
        });
        const nodeArtifact: ProgressNode = {
          nodeId: row.id,
          name: row.name,
          role: "authoritative-chat-store",
          host: nodeGuard.classification.urlIdentity.hostname,
          database: nodeGuard.identity.database,
          fingerprint: nodeGuard.identity.fingerprint,
          environment: nodeGuard.classification.role,
          artifactKey: nodeKey,
          artifactSha256: streamed.encryptedSha256,
          gzipSha256: streamed.gzipSha256,
          sizeBytes: streamed.encryptedBytes,
          rows: streamed.manifest.totalRows,
          tables: streamed.manifest.tables.length,
          schemaVersion: streamed.manifest.schemaVersion ?? null,
          checksums: Object.keys(streamed.manifest.checksums ?? {}).length,
          writerEpochs,
          watermarks: streamed.manifest.watermarks ?? null,
          durationMs: roundMs(performance.now() - nodeStarted),
        };
        progress.nodes[row.id] = nodeArtifact;
        const progressManifest = { progress };
        await sql`
          update backup_runs
          set manifest = ${sql.json(progressManifest as unknown as postgres.JSONValue)}
          where id = ${runId}
        `;
      } finally {
        await nodeSql.end({ timeout: 3 }).catch(() => undefined);
      }
    }
    timings.nodeBackupMs = roundMs(
      Object.values(progress.nodes).reduce((sum, node) => sum + node.durationMs, 0),
    );

    const nodeArtifacts = nodeRows.map((row) => progress!.nodes[row.id]!);
    const cluster = {
      version: 1,
      backupDay: day,
      startedAt: startedAt.toISOString(),
      consistency: {
        control: "repeatable-read read-only snapshot",
        nodes: "per-node repeatable-read read-only snapshot",
        globallyAtomic: false,
        writesDuringBackupPossible: true,
        note: "Restore control state and all node artifacts, then reconcile replication_changes; snapshots are per database, not globally atomic.",
      },
      writerEpochs: placements.map((p) => ({
        partitionKey: p.partition_key,
        writerNodeId: p.writer_node_id,
        writerName: p.writer_name,
        canonicalNodeId: p.canonical_node_id,
        canonicalName: p.canonical_name,
        ownershipEpoch: Number(p.ownership_epoch),
        routeEpoch: Number(p.route_epoch ?? 0),
        version: Number(p.version ?? 0),
        migrationState: p.migration_state,
        replicationState: p.replication_state,
        authorityValidUntil: p.authority_valid_until,
      })),
      fences: fences.map((fence) => ({
        partitionKey: fence.partition_key,
        activeEpoch: Number(fence.active_epoch),
        previousEpoch:
          fence.previous_epoch === null ? null : Number(fence.previous_epoch),
        fencedAt: fence.fenced_at,
        fencedBy: fence.fenced_by,
        fencingToken: fence.fencing_token,
        authorityValidUntil: fence.authority_valid_until,
        updatedAt: fence.updated_at,
      })),
      replicationCheckpoints: replication.map((row) => ({
        partitionKey: row.partition_key,
        targetNodeId: row.target_node_id,
        writerNodeId: row.writer_node_id,
        writerEpoch: Number(row.writer_epoch),
        lastChangeId: Number(row.last_change_id),
        lastChangeXid: row.last_change_xid === null ? null : Number(row.last_change_xid),
        updatedAt: row.updated_at,
      })),
      nodeCount: nodeArtifacts.length,
      nodes: nodeArtifacts,
      complete: true,
    };

    // Control artifact carries the cluster map inside its encrypted manifest.
    const controlStarted = performance.now();
    const controlStreamed = await streamDailyBackup({
      sql,
      target,
      objectKey: controlKey,
      key,
      createdAt: startedAt,
      source,
      extraManifest: { cluster },
    });
    timings.controlBackupMs = roundMs(performance.now() - controlStarted);
    const manifest: DumpManifest = {
      ...controlStreamed.manifest,
      watermarks: {
        ...(controlStreamed.manifest.watermarks ?? {}),
        gzipSha256: controlStreamed.gzipSha256,
      },
      cluster,
    };
    if (controlStreamed.encryptedBytes < 20) {
      throw new Error("encrypted artifact is empty");
    }
    // Upload verification before marking recoverable or pruning anything.
    const uploaded = await target.list(controlKey);
    const uploadedExact = uploaded.find((item) => item.key === controlKey);
    if (!uploadedExact || uploadedExact.size !== controlStreamed.encryptedBytes) {
      throw new Error("backup_upload_verification_failed");
    }
    const verification = {
      encryptedSha256: controlStreamed.encryptedSha256,
      gzipSha256: controlStreamed.gzipSha256,
      schemaVersion: manifest.schemaVersion ?? null,
      checksumTables: Object.keys(manifest.checksums).length,
      encryption: "AES-256-GCM-chunked-v2",
      streaming: true,
      source,
      cluster: {
        nodeCount: nodeArtifacts.length,
        nodes: nodeArtifacts.map((node) => ({
          nodeId: node.nodeId,
          name: node.name,
          artifactKey: node.artifactKey,
          artifactSha256: node.artifactSha256,
          fingerprint: node.fingerprint,
          writerEpochs: node.writerEpochs,
        })),
        placements: cluster.writerEpochs,
        complete: true,
      },
    };
    await sql`
      update backup_runs
      set status = 'ok', started_at = ${startedAt.toISOString()}::timestamptz,
          finished_at = now(), size_bytes = ${controlStreamed.encryptedBytes},
          object_key = ${controlKey},
          manifest = ${sql.json(manifest as unknown as postgres.JSONValue)},
          verification = ${sql.json(verification as unknown as postgres.JSONValue)},
          recoverable = true, error = null
      where id = ${runId}
    `;

    let retention: { kept: number; pruned: number } | null = null;
    if (process.env.CHAT_BACKUP_PRUNE !== "false") {
      const retentionStarted = performance.now();
      if (
        !sourceMatchesDestination({
          sourceEnvironment: source.environment,
          sourcePrefix: source.objectPrefix,
          destinationPrefix: prefix,
        })
      ) {
        throw new Error("backup_retention_source_namespace_mismatch");
      }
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
      // Never delete the freshly verified object or any key outside the exact
      // isolated cloud-staging prefix.
      const safeDeletions = deletions.filter((item) => {
        if (item === controlKey) return false;
        try {
          assertKeyWithinNamespace(item, prefix, "daily");
          return namespaceFromPrefix(item) === "cloud-staging";
        } catch {
          return false;
        }
      });
      for (const keyToDelete of safeDeletions) await target.delete(keyToDelete);
      retention = {
        kept: artifacts.length - safeDeletions.length,
        pruned: safeDeletions.length,
      };
      timings.retentionMs = roundMs(performance.now() - retentionStarted);
    }
    timings.totalMs = roundMs(performance.now() - runStarted);

    return {
      ok: true,
      kind,
      objectKey: controlKey,
      prefix,
      bucket: config.bucket,
      sizeBytes: controlStreamed.encryptedBytes,
      encryptedSha256: controlStreamed.encryptedSha256,
      gzipSha256: controlStreamed.gzipSha256,
      rows: manifest.totalRows,
      tables: manifest.tables.length,
      schemaVersion: manifest.schemaVersion ?? null,
      source,
      cluster: {
        nodeCount: nodeArtifacts.length,
        nodes: nodeArtifacts.map((node) => ({
          nodeId: node.nodeId,
          name: node.name,
          artifactKey: node.artifactKey,
          artifactSha256: node.artifactSha256,
          fingerprint: node.fingerprint,
          writerEpochs: node.writerEpochs,
          rows: node.rows,
          tables: node.tables,
          sizeBytes: node.sizeBytes,
        })),
        placements: cluster.writerEpochs,
        fences: cluster.fences,
        replicationCheckpoints: cluster.replicationCheckpoints,
        complete: true,
      },
      retention,
      timings,
      finishedAt: new Date().toISOString(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (runId) {
      await sql`
        update backup_runs
        set status = 'failed', finished_at = now(), error = ${message.slice(0, 500)}
        where id = ${runId}
      `.catch(() => undefined);
    }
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
    sourcePrefix: string | null;
    sourceEnvironment: string | null;
    complete: boolean | null;
  } | null;
  checkedAt: string;
};

/** Checks the isolated cloud-staging daily prefix and manifest source identity. */
export async function checkAuthoritativeBackupFreshness(
  options: { maxAgeHours?: number } = {},
): Promise<BackupFreshness> {
  const maxAgeHours = options.maxAgeHours ?? 26;
  const databaseUrl = process.env.DATABASE_URL;
  const classification = databaseUrl ? classifyDatabaseTarget(databaseUrl) : null;
  let expectedPrefix: string;
  const alerts: string[] = [];
  try {
    const resolved = resolveBackupNamespace({
      role: classification?.role ?? "unknown",
      environment: process.env.CHATMESH_ENVIRONMENT,
      configuredPrefix: process.env.CHAT_BACKUP_PREFIX,
    });
    expectedPrefix = resolved.prefix;
    if (classification?.role === "staging" && resolved.namespace !== "cloud-staging") {
      alerts.push(`backup_prefix_not_cloud_staging:${resolved.namespace}`);
    }
  } catch (error) {
    expectedPrefix = (process.env.CHAT_BACKUP_PREFIX ?? "").replace(/\/$/, "");
    alerts.push(
      `backup_namespace_invalid:${error instanceof Error ? error.message.slice(0, 80) : "unknown"}`,
    );
  }
  const config = r2ConfigFromEnv();
  const checkedAt = new Date();
  let latestDailyKey: string | null = null;
  let latestDailyDate: string | null = null;
  let latestDailyAgeHours: number | null = null;
  if (!config) {
    alerts.push("r2_not_configured");
  } else if (expectedPrefix) {
    const target = new R2Target(config);
    const objects = await target.list(`${expectedPrefix}/daily/`);
    const daily = objects
      .map((item) => ({
        key: item.key,
        date: backupDateFromKey(item.key) ?? "",
        lastModified: item.lastModified,
      }))
      .filter(
        (item) =>
          /^\d{4}-\d{2}-\d{2}$/.test(item.date) &&
          isKeyWithinNamespace(item.key, expectedPrefix, "daily") &&
          // Cluster node artifacts live under /nodes/ and have no own
          // backup_runs row; only the control artifact is authoritative here.
          !item.key.includes("/nodes/"),
      )
      .sort((a, b) =>
        a.date < b.date ? 1 : a.date > b.date ? -1 : a.key < b.key ? 1 : -1,
      );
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
  if (
    databaseUrl &&
    (classification?.role === "staging" || classification?.role === "loopback")
  ) {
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
          source_prefix: string | null;
          source_environment: string | null;
          complete: boolean | null;
        }[]
      >`
        select id, kind, status, object_key, finished_at::text as finished_at, recoverable,
               manifest->'source'->>'objectPrefix' as source_prefix,
               manifest->'source'->>'environment' as source_environment,
               (manifest->'cluster'->>'complete')::boolean as complete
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
          sourcePrefix: row.source_prefix,
          sourceEnvironment: row.source_environment,
          complete: row.complete,
        };
        if (row.status !== "ok") alerts.push(`latest_backup_run_status:${row.status}`);
        if (row.complete === false) alerts.push("latest_backup_incomplete");
        if (
          row.object_key &&
          !isKeyWithinNamespace(row.object_key, expectedPrefix, "daily")
        ) {
          alerts.push("latest_backup_run_wrong_prefix");
        }
        if (
          !sourceMatchesDestination({
            sourceEnvironment: row.source_environment,
            sourcePrefix: row.source_prefix,
            destinationPrefix: expectedPrefix,
          })
        ) {
          alerts.push("latest_backup_source_namespace_mismatch");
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
