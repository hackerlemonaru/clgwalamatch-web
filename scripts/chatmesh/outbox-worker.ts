/**
 * Persistent outbox dispatch worker for the laptop staging node.
 *
 * It drains transactional outbox hints while the local database is awake and
 * backs off when the NOVA memory controller requests deferred work. In
 * production, prefers the request `after()` hook + scheduled maintenance so a
 * always-on worker does not keep Neon compute active.
 *
 * Env:
 *   OUTBOX_POLL_MS        default 2000
 *   NOVA_STATUS_PATH      default /run/nova-memory/status.json
 */
import { existsSync, readFileSync } from "node:fs";
import { loadChatmeshEnv } from "./env";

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
  // Force pool initialization early so a bad DATABASE_URL fails fast.
  getDb();
  console.log(`outbox-worker started: poll=${POLL_MS}ms once=${ONCE}`);
  let lastDeferredLog = 0;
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
      const result = await dispatchOutbox({ limit: 50 });
      if (result.claimed > 0) {
        console.log(
          `outbox dispatched: claimed=${result.claimed} published=${result.published} ` +
            `failed=${result.failed} adapters=${result.adapters}`,
        );
      }
    } catch (error) {
      console.error(`outbox cycle failed: ${String(error).slice(0, 200)}`);
    }
    if (ONCE) return;
    await sleep(Math.max(0, POLL_MS - (Date.now() - started)));
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("outbox-worker fatal:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
