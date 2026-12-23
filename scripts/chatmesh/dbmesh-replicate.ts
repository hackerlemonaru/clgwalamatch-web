/**
 * DatabaseMesh standby replication and unavailable-source failover CLI.
 *
 * Usage:
 *   tsx scripts/chatmesh/dbmesh-replicate.ts --once
 *   tsx scripts/chatmesh/dbmesh-replicate.ts --watch
 *   tsx scripts/chatmesh/dbmesh-replicate.ts --failover --partition=<key> [--to=<nodeId>] --reason=<text>
 *
 * Requires CHATMESH_APP_MESH=1 and CHATMESH_DB_NODES or CHATMESH_DB_NODE_<n>_(ID|NAME|URL)
 * (or the staging defaults CHAT_NEON_DATABASE_URL_2/_3B) plus DATABASE_URL as the
 * control database. SetDefaultResultOrder ipv4first matches the other Neon scripts.
 */
import { setDefaultResultOrder } from "node:dns";
setDefaultResultOrder("ipv4first");
import { loadChatmeshEnv } from "./env";
import {
  assertDatabaseTarget,
  assertDatabaseTargets,
} from "@/lib/chatmesh/safety/database-identity";
loadChatmeshEnv();
import { getDb } from "@/lib/db";
import {
  failoverUnavailablePartition,
  replicateAllPartitions,
  replicationLagMs,
  startMeshReplicator,
  stopMeshReplicator,
} from "@/lib/chatmesh/dbmesh/replication";
import { resetAppMeshForTests } from "@/lib/chatmesh/dbmesh/app-router";

const args = process.argv.slice(2);
function flag(name: string): string | null {
  const prefix = `--${name}=`;
  const hit = args.find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function meshNodeUrls(): string[] {
  const urls = new Set<string>();
  if (process.env.CHATMESH_DB_NODES) {
    try {
      const parsed = JSON.parse(process.env.CHATMESH_DB_NODES) as Array<{ url?: string }>;
      for (const item of parsed) if (item?.url) urls.add(item.url);
    } catch {
      // app-router will reject malformed CHATMESH_DB_NODES; keep classification
      // fail-closed by not inventing node URLs from a malformed override.
    }
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (/^CHATMESH_DB_NODE_\d+_URL$/.test(key) && value) urls.add(value);
  }
  if (urls.size === 0) {
    for (const key of ["CHAT_NEON_DATABASE_URL_2", "CHAT_NEON_DATABASE_URL_3B"]) {
      const value = process.env[key];
      if (value) urls.add(value);
    }
  }
  return [...urls];
}

async function main() {
  if (!process.env.CHATMESH_APP_MESH) {
    throw new Error("CHATMESH_APP_MESH=1 is required for mesh replication");
  }
  const failover = args.includes("--failover");
  const operation = failover ? "dbmesh-failover" : "dbmesh-replicate";
  await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation,
  });
  const nodeUrls = meshNodeUrls();
  if (nodeUrls.length === 0) {
    throw new Error("mesh node URLs are required for database target validation");
  }
  await assertDatabaseTargets({
    targets: nodeUrls.map((url, index) => ({ label: `node${index + 1}`, url })),
    operation,
    // During an unavailable-source failover the source node may be down;
    // validate its classification without requiring a live probe.
    connect: !failover,
  });
  if (args.includes("--failover")) {
    const partition = flag("partition");
    if (!partition) throw new Error("--partition is required");
    const result = await failoverUnavailablePartition({
      partitionKey: partition,
      toNodeId: flag("to") ?? undefined,
      actor: flag("actor") ?? "dbmesh-operator",
      reason: flag("reason") ?? "source_unavailable",
      drain: flag("drain") !== "false",
    });
    console.log(
      JSON.stringify({ action: "failover_unavailable", partition, ...result }, null, 2),
    );
    return;
  }
  if (args.includes("--watch")) {
    const every = Math.max(1000, Number(flag("interval-ms") ?? 5000) || 5000);
    console.log(JSON.stringify({ action: "watch", intervalMs: every }));
    const loop = async () => {
      const results = await replicateAllPartitions();
      console.log(JSON.stringify({ at: new Date().toISOString(), results }));
    };
    let running = true;
    process.on("SIGINT", () => {
      running = false;
      stopMeshReplicator();
    });
    while (running) {
      try {
        await loop();
      } catch (error) {
        console.error(
          "replicate pass failed",
          error instanceof Error ? error.message : error,
        );
      }
      await sleep(every);
    }
    return;
  }
  const results = await replicateAllPartitions();
  const lag = await replicationLagMs();
  console.log(JSON.stringify({ action: "replicate_once", results, lag }, null, 2));
  if (args.includes("--status")) {
    const control = getDb();
    console.log(JSON.stringify({ action: "status", control: Boolean(control) }));
  }
  void startMeshReplicator;
  void stopMeshReplicator;
  void resetAppMeshForTests;
}

main()
  .then(() => {
    setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
  })
  .catch((error) => {
    console.error(
      "dbmesh-replicate failed:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
