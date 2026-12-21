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

async function main() {
  if (!process.env.CHATMESH_APP_MESH) {
    throw new Error("CHATMESH_APP_MESH=1 is required for mesh replication");
  }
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
