import { writeFileSync } from "node:fs";
import { snapshotDbMetrics, withDbFeature } from "@/lib/db/metrics";
/**
 * Persistent outbox dispatch worker for the laptop staging node.
 *
 * Phase 4 adaptive scheduling:
 * - active cycles keep latency low and drop the idle delay on a full batch
 * - idle cycles back off exponentially up to OUTBOX_MAX_IDLE_MS (default 30s)
 *   instead of a fixed 2 s poll (which, against a cloud DB, generates up to
 *   43,200 polling cycles per day and prevents Neon autosuspend)
 * - a production deployment should NOT run this worker continuously against
 *   Neon: dispatch runs through the request after() hook plus maintenance, so
 *   compute can suspend between requests. Point the worker at the always-on
 *   local/laptop Postgres or run it with --once from a timer.
 *
 * Env:
 *   OUTBOX_POLL_MS        base delay (default 2000)
 *   OUTBOX_MAX_IDLE_MS    max idle backoff (default 30000)
 *   OUTBOX_IDLE_EXIT_MS   clean exit after idle since last work (default 300000; 0 disables for local Postgres)
 *   NOVA_STATUS_PATH      default /run/nova-memory/status.json
 */
import { existsSync, readFileSync } from "node:fs";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { dispatchOutbox } from "@/lib/chatmesh/realtime/dispatch";
import { getDb } from "@/lib/db";

function deferForNova(): { defer: boolean; reason: string } {
  const path = process.env.NOVA_STATUS_PATH ?? "/run/nova-memory/status.json";
  if (!existsSync(path)) return { defer: false, reason: "no_status" };
  try {
    const status = JSON.parse(readFileSync(path, "utf8")) as {
      defer_optional_jobs?: boolean;
      reduce_new_workloads?: boolean;
    };
    if (status.reduce_new_workloads)
      return { defer: true, reason: "reduce_new_workloads" };
    if (status.defer_optional_jobs) return { defer: true, reason: "defer_optional_jobs" };
  } catch {
    return { defer: false, reason: "unreadable_status" };
  }
  return { defer: false, reason: "ok" };
}

const ONCE = process.argv.includes("--once");
const POLL_MS = Math.max(500, Number(process.env.OUTBOX_POLL_MS ?? 2000) || 2000);
const MAX_IDLE_MS = Math.max(
  POLL_MS,
  Number(process.env.OUTBOX_MAX_IDLE_MS ?? 30_000) || 30_000,
);
// B55: a 30s idle poll still wakes a cloud database 2,880 times/day and blocks
// Neon autosuspend. After this idle window the worker exits cleanly (code 0)
// so an external scheduler can re-invoke `--once` only when work exists.
// Set OUTBOX_IDLE_EXIT_MS=0 for always-on local/laptop Postgres.
const IDLE_EXIT_MS = Math.max(0, Number(process.env.OUTBOX_IDLE_EXIT_MS ?? 300_000) || 0);

let stopping = false;
process.on("SIGTERM", () => {
  stopping = true;
});
process.on("SIGINT", () => {
  stopping = true;
});

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation: "outbox-worker",
  });
  getDb();
  console.log(
    `outbox-worker started: poll=${POLL_MS}ms maxIdle=${MAX_IDLE_MS}ms once=${ONCE}`,
  );
  let lastDeferredLog = 0;
  let idleDelay = POLL_MS;
  let idleCycles = 0;
  let lastWorkAt = Date.now();
  while (!stopping) {
    const started = Date.now();
    const nova = deferForNova();
    if (nova.defer) {
      if (Date.now() - lastDeferredLog > 60_000) {
        console.log(`outbox-worker deferred by NOVA: ${nova.reason}`);
        lastDeferredLog = Date.now();
      }
      if (ONCE) return;
      await sleep(Math.max(POLL_MS, 15_000));
      continue;
    }
    try {
      const result = await withDbFeature("outbox_processing", () =>
        dispatchOutbox({ limit: 50 }),
      );
      if (result.claimed > 0) {
        idleDelay = POLL_MS;
        idleCycles = 0;
        lastWorkAt = Date.now();
        console.log(
          `outbox dispatched: claimed=${result.claimed} published=${result.published} ` +
            `failed=${result.failed} deliveries=${result.deliveries} ` +
            `skipped=${result.skippedDestinations} adapters=${result.adapters}`,
        );
        if (ONCE) return;
        // A full batch means more work is likely waiting: continue promptly.
        await sleep(
          result.claimed >= 50 ? 0 : Math.max(0, POLL_MS - (Date.now() - started)),
        );
      } else {
        idleCycles += 1;
        idleDelay = Math.min(MAX_IDLE_MS, Math.max(POLL_MS, idleDelay * 2));
        if (ONCE) return;
        if (IDLE_EXIT_MS > 0 && Date.now() - lastWorkAt >= IDLE_EXIT_MS) {
          console.log(
            `outbox-worker idle exit after ${Date.now() - lastWorkAt}ms without work (idleExit=${IDLE_EXIT_MS}ms)`,
          );
          return;
        }
        // Add +-10% jitter so multiple workers do not poll in lockstep.
        const jitter = 0.9 + Math.random() * 0.2;
        const sleepMs = Math.max(
          0,
          Math.round(idleDelay * jitter) - (Date.now() - started),
        );
        // Never sleep past the idle-exit deadline.
        const boundedSleep =
          IDLE_EXIT_MS > 0
            ? Math.min(sleepMs, Math.max(0, lastWorkAt + IDLE_EXIT_MS - Date.now()))
            : sleepMs;
        await sleep(boundedSleep);
      }
      if (idleCycles > 0 && idleCycles % 20 === 0) {
        console.log(`outbox-worker idle: cycles=${idleCycles} delay=${idleDelay}ms`);
      }
    } catch (error) {
      console.error(`outbox cycle failed: ${String(error).slice(0, 200)}`);
      if (ONCE) throw error;
      idleDelay = Math.min(MAX_IDLE_MS, Math.max(POLL_MS, idleDelay * 2));
      await sleep(idleDelay);
    }
  }
}

main()
  .then(() => {
    if (process.env.CHATMESH_METRICS_OUT) {
      writeFileSync(
        process.env.CHATMESH_METRICS_OUT,
        JSON.stringify(snapshotDbMetrics(), null, 2),
      );
    }
    process.exit(0);
  })
  .catch((error) => {
    console.error("outbox-worker fatal:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
