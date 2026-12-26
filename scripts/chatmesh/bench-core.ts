/**
 * Synthetic staging benchmark of the durable chat core against a loopback
 * Postgres database. Creates dedicated synthetic users/matches and never
 * touches production.
 *
 * Usage:
 *   DATABASE_URL=postgres://... node bench-core.mjs [--levels=50,100,250,500] [--out=...]
 */
import { writeFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTarget } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { getDb } from "@/lib/db";
import { matches, users } from "@/lib/db/schema";
import { appendMessage, syncConversation } from "@/lib/chatmesh/core/chat";

function arg(name: string, fallback = ""): string {
  const prefix = `--${name}=`;
  const hit = process.argv.find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const LEVELS = arg("levels", "50,100,250,500")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);
const OUT = arg("out", "");
const RUN_ID = `${Date.now().toString(36)}`;

type Sample = { sendMs: number; syncMs: number; ok: boolean };
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}
function summary(values: number[]) {
  return {
    count: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    max: percentile(values, 100),
    avg:
      values.length > 0
        ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100
        : null,
  };
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  await assertDatabaseTarget({
    url: process.env.DATABASE_URL,
    operation: "bench-core",
  });
  const db = getDb();
  const maxUsers = Math.max(...LEVELS);
  const pairs: { matchId: string; userA: string; userB: string }[] = [];

  for (let i = 0; i < maxUsers; i += 1) {
    const userA = `bench-a-${RUN_ID}-${i}`;
    const userB = `bench-b-${RUN_ID}-${i}`;
    await db
      .insert(users)
      .values([
        { id: userA, name: `Bench A ${i}`, email: `${userA}@bench.invalid` },
        { id: userB, name: `Bench B ${i}`, email: `${userB}@bench.invalid` },
      ])
      .onConflictDoNothing();
    const [a, b] = userA < userB ? [userA, userB] : [userB, userA];
    const [match] = await db
      .insert(matches)
      .values({ userA: a, userB: b })
      .onConflictDoNothing()
      .returning({ id: matches.id });
    if (match) {
      pairs.push({ matchId: match.id, userA: a, userB: b });
    } else {
      const [existing] = await db
        .select({ id: matches.id })
        .from(matches)
        .where(sql`user_a = ${a} and user_b = ${b}`)
        .limit(1);
      if (existing) pairs.push({ matchId: existing.id, userA: a, userB: b });
    }
  }

  const results: Record<string, unknown>[] = [];
  for (const level of LEVELS) {
    const samples: Sample[] = [];
    const start = performance.now();
    let cursor = 0;
    const workerCount = Math.min(level, 50);
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= level) return;
        const pair = pairs[index]!;
        const clientId = `bench-${RUN_ID}-${level}-${index}`;
        const t0 = performance.now();
        let ok = false;
        try {
          const result = await db.transaction((tx) =>
            appendMessage(tx, {
              matchId: pair.matchId,
              senderId: pair.userA,
              clientId,
              body: `synthetic load ${index}`,
              kind: "text",
            }),
          );
          ok = result.status === "created" || result.status === "duplicate";
        } catch {
          ok = false;
        }
        const sendMs = performance.now() - t0;
        const t1 = performance.now();
        try {
          const page = await syncConversation({
            matchId: pair.matchId,
            userId: pair.userB,
            after: 0,
            limit: 50,
          });
          if (!page) ok = false;
        } catch {
          ok = false;
        }
        const syncMs = performance.now() - t1;
        samples.push({ sendMs, syncMs, ok });
      }
    });
    await Promise.all(workers);
    const durationMs = Math.round(performance.now() - start);
    const okSamples = samples.filter((sample) => sample.ok);
    const result = {
      concurrentUsers: level,
      operations: samples.length,
      ok: okSamples.length,
      failed: samples.length - okSamples.length,
      durationMs,
      throughputOpsPerSec:
        Math.round((okSamples.length / Math.max(1, durationMs)) * 1000 * 100) / 100,
      sendLatencyMs: summary(okSamples.map((sample) => sample.sendMs)),
      syncLatencyMs: summary(okSamples.map((sample) => sample.syncMs)),
    };
    results.push(result);
    console.log(
      `users=${level} ok=${result.ok}/${result.operations} sendP95=${result.sendLatencyMs.p95}ms ` +
        `syncP95=${result.syncLatencyMs.p95}ms throughput=${result.throughputOpsPerSec}ops/s`,
    );
  }
  const output = {
    generatedAt: new Date().toISOString(),
    runId: RUN_ID,
    levels: results,
  };
  if (OUT) writeFileSync(OUT, JSON.stringify(output, null, 2));
  process.exit(0);
}

main().catch((error) => {
  console.error("bench-core failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
