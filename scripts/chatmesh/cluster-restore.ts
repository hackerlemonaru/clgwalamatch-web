/**
 * B94 independent cluster restore drill (no NOVA dependency).
 *
 * Downloads the latest cloud-staging control backup and every authoritative
 * node artifact referenced by its cluster manifest from R2, verifies artifact
 * checksums/namespace identity, restores each into a fresh loopback PostgreSQL
 * database, verifies counts/checksums/schema/preserved deletion metadata and
 * cross-checks control placements + writer epochs against the restored nodes.
 *
 * Usage:
 *   pnpm tsx scripts/chatmesh/cluster-restore.ts \
 *     --target-url=postgres://cwm:cwm@127.0.0.1:56433/postgres \
 *     --control-key=<key> --control-sha256=<encryptedSha256> --out=.secrets/cluster-restore.json
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { type Readable, Transform } from "node:stream";
import postgres from "postgres";
import { loadChatmeshEnv } from "./env";

loadChatmeshEnv();

import { backupEncryptionKey } from "@/lib/chatmesh/backup/crypto";
import {
  assertKeyWithinNamespace,
  isKeyWithinNamespace,
  resolveBackupNamespace,
  sourceMatchesDestination,
} from "@/lib/chatmesh/backup/namespace";
import { applyMigrationsToUrl } from "@/lib/chatmesh/dbmesh/adapters";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";
import {
  PRESERVED_RECORD_TABLES,
  R2Target,
  collectSchemaVersion,
  isSchemaCompatible,
  r2ConfigFromEnv,
  restoreEncryptedStream,
  verifyRestoredCounts,
  verifyRestoredIntegrity,
  type BackupTarget,
  type DumpManifest,
} from "./backup-lib";

function arg(name: string, fallback = ""): string {
  const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
  return hit ? hit.slice(`--${name}=`.length) : fallback;
}

const PREFIX = (arg("prefix", "backups/chatmesh/cloud-staging") || "").replace(/\/$/, "");
const TARGET_BASE = arg("target-url");
const OUT = arg("out", ".secrets/cluster-restore.json");
const CONTROL_KEY_ARG = arg("control-key");
const CONTROL_SHA_ARG = arg("control-sha256");

function assertLoopback(raw: string): void {
  const url = new URL(raw);
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)) {
    throw new Error("cluster-restore refuses a non-loopback target database");
  }
}

function safeDbName(base: string, suffix: string): string {
  const raw = `${base}_${suffix}`.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase();
  return raw.slice(0, 60);
}

type RestoredArtifact = {
  key: string;
  database: string;
  expectedSha256: string | null;
  actualSha256: string;
  shaMatch: boolean | null;
  encryptedBytes: number;
  restoredTables: number;
  restoredRows: number;
  countsOk: boolean;
  integrityOk: boolean;
  schemaCompatible: boolean;
  schemaVersion: { manifest: number | null; restored: number | null };
  namespaceMatch: boolean;
  preservedOk: boolean;
  manifest: DumpManifest;
  restoredCounts: Record<string, number>;
  failures: string[];
};

async function restoreArtifact(input: {
  target: BackupTarget;
  key: string;
  expectedSha256: string | null;
  database: string;
  adminUrl: string;
  baseUrl: URL;
  keyBytes: Buffer;
}): Promise<RestoredArtifact> {
  const failures: string[] = [];
  const targetUrl = new URL(input.baseUrl.toString());
  targetUrl.pathname = `/${input.database}`;
  const targetUrlRaw = targetUrl.toString();
  await assertDatabaseTarget({
    url: targetUrlRaw,
    operation: "cluster-restore",
    connect: false,
  });
  const startedAt = Date.now();
  console.log(`cluster-restore: start database=${input.database} key=${input.key}`);
  const admin = postgres(input.adminUrl, { max: 1 });
  try {
    await admin.unsafe(`drop database if exists "${input.database}" with (force)`);
    await admin.unsafe(`create database "${input.database}"`);
  } finally {
    await admin.end({ timeout: 3 }).catch(() => undefined);
  }
  console.log(
    `cluster-restore: created database=${input.database} elapsedMs=${Date.now() - startedAt}`,
  );
  await applyMigrationsToUrl(targetUrlRaw);
  console.log(
    `cluster-restore: migrated database=${input.database} elapsedMs=${Date.now() - startedAt}`,
  );

  const target = postgres(targetUrlRaw, { max: 1, connect_timeout: 20 });
  try {
    const stream = await input.target.getStream?.(input.key);
    if (!stream) throw new Error(`artifact_not_found:${input.key}`);
    const hasher = createHash("sha256");
    let encryptedBytes = 0;
    const hashing = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hasher.update(chunk);
        encryptedBytes += chunk.length;
        callback(null, chunk);
      },
    });
    const hashedStream = stream.pipe(hashing) as Readable;
    const restored = await restoreEncryptedStream({
      encrypted: hashedStream,
      key: input.keyBytes,
      targetSql: target,
      truncateTarget: true,
    });
    const actualSha256 = hasher.digest("hex");
    console.log(
      `cluster-restore: restored database=${input.database} elapsedMs=${Date.now() - startedAt} encryptedBytes=${encryptedBytes}`,
    );
    const shaMatch =
      input.expectedSha256 === null ? null : actualSha256 === input.expectedSha256;
    if (shaMatch === false) failures.push("artifact_checksum_mismatch");
    const manifest = restored.manifest;
    const counts = await verifyRestoredCounts(target, manifest);
    if (!counts.ok) failures.push(`row_count_mismatches:${counts.mismatches.length}`);
    const integrity = await verifyRestoredIntegrity(target, manifest);
    if (!integrity.ok)
      failures.push(`integrity_mismatches:${integrity.mismatches.join("|")}`);
    console.log(
      `cluster-restore: verified counts+integrity database=${input.database} elapsedMs=${Date.now() - startedAt}`,
    );
    const restoredSchema = await collectSchemaVersion(target);
    const schemaCompatible = isSchemaCompatible(manifest.schemaVersion, restoredSchema);
    if (!schemaCompatible) failures.push("schema_incompatible");
    const namespaceMatch =
      manifest.source !== undefined &&
      sourceMatchesDestination({
        sourceEnvironment: manifest.source.environment,
        sourcePrefix: manifest.source.objectPrefix,
        destinationPrefix: PREFIX,
      });
    if (!namespaceMatch) failures.push("source_namespace_mismatch");
    let preservedOk = true;
    for (const table of PRESERVED_RECORD_TABLES) {
      const entry = manifest.tables.find((item) => item.name === table);
      if (!entry) continue;
      const actual = restored.restoredCounts[table] ?? 0;
      if (actual !== entry.rows) {
        preservedOk = false;
        failures.push(`preserved_record_mismatch:${table}:${actual}!=${entry.rows}`);
      }
    }
    return {
      key: input.key,
      database: input.database,
      expectedSha256: input.expectedSha256,
      actualSha256,
      shaMatch,
      encryptedBytes,
      restoredTables: Object.keys(restored.restoredCounts).length,
      restoredRows: Object.values(restored.restoredCounts).reduce((sum, n) => sum + n, 0),
      countsOk: counts.ok,
      integrityOk: integrity.ok,
      schemaCompatible,
      schemaVersion: {
        manifest: manifest.schemaVersion ?? null,
        restored: restoredSchema,
      },
      namespaceMatch,
      preservedOk,
      manifest,
      restoredCounts: restored.restoredCounts,
      failures,
    };
  } finally {
    await target.end({ timeout: 3 }).catch(() => undefined);
  }
  console.log(
    `cluster-restore: done database=${input.database} elapsedMs=${Date.now() - startedAt}`,
  );
}

async function main() {
  if (!TARGET_BASE)
    throw new Error("--target-url (loopback postgres server URL) is required");
  assertLoopback(TARGET_BASE);
  const resolved = resolveBackupNamespace({
    role: "staging",
    environment: "staging",
    configuredPrefix: PREFIX,
  });
  if (resolved.namespace !== "cloud-staging") {
    throw new Error(
      `cluster_restore_requires_cloud-staging_namespace:got=${resolved.namespace}`,
    );
  }
  const config = r2ConfigFromEnv();
  if (!config) throw new Error("R2 is not configured");
  const target = new R2Target(config);
  let controlKey = CONTROL_KEY_ARG;
  if (!controlKey) {
    const objects = await target.list(`${PREFIX}/daily/`);
    const controls = objects
      .map((item) => item.key)
      .filter(
        (key) =>
          /\/cwm-daily-[^/]+\.cwm\.enc$/.test(key) &&
          isKeyWithinNamespace(key, PREFIX, "daily"),
      )
      .sort()
      .reverse();
    controlKey = controls[0] ?? "";
  }
  if (!controlKey) throw new Error(`no_control_backup_under:${PREFIX}/daily`);
  assertKeyWithinNamespace(controlKey, PREFIX, "daily");
  const keyBytes = backupEncryptionKey();
  const baseUrl = new URL(TARGET_BASE);
  const adminUrlObj = new URL(TARGET_BASE);
  adminUrlObj.pathname = "/postgres";
  const adminUrl = adminUrlObj.toString();
  const baseDbName =
    baseUrl.pathname.replace(/^\//, "").replace(/[^a-zA-Z0-9_]/g, "_") || "cwm";

  console.log(`cluster-restore: control=${controlKey} prefix=${PREFIX}`);
  const control = await restoreArtifact({
    target,
    key: controlKey,
    expectedSha256: CONTROL_SHA_ARG || null,
    database: safeDbName(baseDbName, "cluster_control"),
    adminUrl,
    baseUrl,
    keyBytes,
  });
  const failures = [...control.failures];
  const cluster = control.manifest.cluster as
    | {
        complete?: boolean;
        nodeCount?: number;
        nodes?: Array<{
          nodeId: string;
          name: string;
          artifactKey: string;
          artifactSha256: string;
          fingerprint: string;
          writerEpochs?: Array<{ partitionKey: string; epoch: number }>;
        }>;
      }
    | undefined;
  if (!cluster || cluster.complete !== true) failures.push("cluster_manifest_incomplete");
  const nodes = cluster?.nodes ?? [];
  if (nodes.length === 0) failures.push("cluster_manifest_no_nodes");
  if (typeof cluster?.nodeCount === "number" && cluster.nodeCount !== nodes.length) {
    failures.push("cluster_node_count_mismatch");
  }

  const nodeResults: RestoredArtifact[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!node) {
      failures.push(`cluster_node_missing_index:${index}`);
      continue;
    }
    assertKeyWithinNamespace(node.artifactKey, PREFIX, "daily");
    const restored = await restoreArtifact({
      target,
      key: node.artifactKey,
      expectedSha256: node.artifactSha256,
      database: safeDbName(baseDbName, `cluster_node_${index}`),
      adminUrl,
      baseUrl,
      keyBytes,
    });
    if (restored.manifest.source?.fingerprint !== node.fingerprint) {
      restored.failures.push("node_fingerprint_mismatch");
    }
    const hasConversationTable = restored.manifest.tables.some(
      (table) => table.name === "conversation_streams" || table.name === "messages",
    );
    if (!hasConversationTable) restored.failures.push("node_missing_conversations_table");
    failures.push(...restored.failures.map((failure) => `${node.name}:${failure}`));
    nodeResults.push(restored);
  }

  // Cross-check restored control placements against restored node artifacts.
  const controlUrl = new URL(TARGET_BASE);
  controlUrl.pathname = `/${control.database}`;
  const controlSql = postgres(controlUrl.toString(), { max: 1 });
  let placements: Array<Record<string, unknown>> = [];
  const restoredPlacementFailures: string[] = [];
  try {
    placements = await controlSql<
      Array<{
        partition_key: string;
        writer_node_id: string | null;
        canonical_node_id: string | null;
        ownership_epoch: string | number;
        migration_state: string;
        replication_state: string;
      }>
    >`
      select partition_key, writer_node_id, canonical_node_id, ownership_epoch,
             migration_state, replication_state
      from database_placements order by partition_key
    `;
    for (const placement of placements) {
      const writerId = String(placement.writer_node_id ?? "");
      const canonicalId = String(placement.canonical_node_id ?? "");
      const node = nodes.find(
        (item) => item.nodeId === writerId || item.nodeId === canonicalId,
      );
      if (!node) {
        restoredPlacementFailures.push(
          `no_artifact_for_placement:${String(placement.partition_key)}`,
        );
        continue;
      }
      const epochEntry = node.writerEpochs?.find(
        (entry) => entry.partitionKey === String(placement.partition_key),
      );
      if (epochEntry && String(epochEntry.epoch) !== String(placement.ownership_epoch)) {
        restoredPlacementFailures.push(
          `writer_epoch_mismatch:${String(placement.partition_key)}:${epochEntry.epoch}!=${String(placement.ownership_epoch)}`,
        );
      }
    }
  } catch (error) {
    restoredPlacementFailures.push(
      `placements_query_failed:${error instanceof Error ? error.message.slice(0, 100) : "unknown"}`,
    );
  } finally {
    await controlSql.end({ timeout: 3 }).catch(() => undefined);
  }
  failures.push(...restoredPlacementFailures);

  const report = {
    ok: failures.length === 0,
    prefix: PREFIX,
    namespace: resolved.namespace,
    targetMode: "independent-loopback-postgres-no-nova",
    control: {
      key: control.key,
      database: control.database,
      actualSha256: control.actualSha256,
      shaMatch: control.shaMatch,
      restoredTables: control.restoredTables,
      restoredRows: control.restoredRows,
      countsOk: control.countsOk,
      integrityOk: control.integrityOk,
      schemaVersion: control.schemaVersion,
      schemaCompatible: control.schemaCompatible,
      namespaceMatch: control.namespaceMatch,
      preservedOk: control.preservedOk,
      preservedTables: Object.fromEntries(
        PRESERVED_RECORD_TABLES.map((table) => [
          table,
          control.restoredCounts[table] ?? 0,
        ]),
      ),
      clusterComplete: cluster?.complete ?? false,
      placementCount: placements.length,
      failures: control.failures,
    },
    nodes: nodeResults.map((node, index) => ({
      nodeId: nodes[index]?.nodeId,
      name: nodes[index]?.name,
      key: node.key,
      database: node.database,
      expectedSha256: node.expectedSha256,
      actualSha256: node.actualSha256,
      shaMatch: node.shaMatch,
      restoredTables: node.restoredTables,
      restoredRows: node.restoredRows,
      countsOk: node.countsOk,
      integrityOk: node.integrityOk,
      schemaVersion: node.schemaVersion,
      schemaCompatible: node.schemaCompatible,
      namespaceMatch: node.namespaceMatch,
      writerEpochs: nodes[index]?.writerEpochs ?? [],
      failures: node.failures,
    })),
    crossNode: {
      placementCount: placements.length,
      failures: restoredPlacementFailures,
    },
    failures,
    checkedAt: new Date().toISOString(),
  };
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    `cluster-restore ${report.ok ? "ok" : "failed"}: control ${control.restoredRows} rows, ` +
      `${nodeResults.length} nodes (${nodeResults.map((node) => node.restoredRows).join("+")} rows), ` +
      `${placements.length} placements, failures=${failures.length}`,
  );
  if (!report.ok) {
    console.error(failures.slice(0, 20).join("\n"));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(
    "cluster-restore failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
