/**
 * DatabaseMesh placement and failover runner (B57 / Task 4).
 *
 * Executes real SQL routing and ownership transfer between two isolated
 * PostgreSQL databases using the DatabaseMesh adapters and dedicated pools.
 * The control database (DATABASE_URL) stores authoritative placement and
 * transfer audit rows; data nodes are selected by registry node names.
 *
 * Env:
 *   DATABASE_URL                control database (placement + audit)
 *   CHAT_NEON_DATABASE_URL_2    node A by default (neon-chatmesh-a2)
 *   CHAT_NEON_DATABASE_URL_3B   node B by default (neon-chatmesh-a3b)
 *
 * Usage:
 *   tsx scripts/chatmesh/dbmesh-failover.ts --check
 *   tsx scripts/chatmesh/dbmesh-failover.ts --route <conversationId>
 *   tsx scripts/chatmesh/dbmesh-failover.ts --status --partition=<key>
 *   tsx scripts/chatmesh/dbmesh-failover.ts --ensure --partition=<key> --writer=A
 *   tsx scripts/chatmesh/dbmesh-failover.ts --transfer --partition=<key> --to=B --actor=operator
 *   tsx scripts/chatmesh/dbmesh-failover.ts --rollback --partition=<key> --actor=operator
 *   tsx scripts/chatmesh/dbmesh-failover.ts --drill
 *
 * Destructive drills require CHAT_DBMESH_DRILL_ALLOWED_HOSTS (comma-separated
 * disposable staging Neon endpoints) and take an exclusive PostgreSQL advisory
 * lock in the control database. The control database and production hosts are
 * always rejected by the allowlist.
 */
import { randomUUID } from "node:crypto";
import { setDefaultResultOrder } from "node:dns";

// The lab network has flaky IPv6; Neon direct endpoints resolve AAAA first,
// which caused intermittent 30s connect/auth timeouts. Prefer IPv4.
setDefaultResultOrder("ipv4first");
import postgres from "postgres";
import { loadChatmeshEnv } from "./env";
import { assertDatabaseTargets } from "@/lib/chatmesh/safety/database-identity";

loadChatmeshEnv();

import { getDb } from "@/lib/db";
import { matches, providerNodes, users } from "@/lib/db/schema";
import { appendMessage, ensureConversation } from "@/lib/chatmesh/core/chat";
import {
  DatabaseMesh,
  DatabaseNodeAdapter,
  applyMigrationsToUrl,
} from "@/lib/chatmesh/dbmesh";
import { withWriterContext } from "@/lib/chatmesh/dbmesh/context";

const args = process.argv.slice(2);
function flag(name: string): string | null {
  const prefix = `--${name}=`;
  const hit = args.find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}
function positionalAfter(name: string): string | null {
  const index = args.indexOf(`--${name}`);
  if (index >= 0 && args[index + 1] && !args[index + 1]!.startsWith("--"))
    return args[index + 1]!;
  return flag(name);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Strict allowlist for destructive failover drills. A drill truncates every
 * public table on the target and fences rows on the source, so it must only
 * ever run against explicitly listed disposable staging databases. The
 * control database and production databases are always rejected.
 */
function assertDrillAllowlist(urls: { A: string; B: string; control: string }) {
  const allowedHosts = (process.env.CHAT_DBMESH_DRILL_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const allowedDbs = (process.env.CHAT_DBMESH_DRILL_ALLOWED_DATABASES ?? "neondb")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (allowedHosts.length === 0) {
    throw new Error(
      "drill_allowlist_missing: set CHAT_DBMESH_DRILL_ALLOWED_HOSTS to the disposable staging Neon hosts",
    );
  }
  const seen = new Set<string>();
  for (const [role, raw] of [
    ["A", urls.A],
    ["B", urls.B],
  ] as const) {
    const url = new URL(raw);
    const dbName = url.pathname.replace(/^\//, "");
    if (!["postgres:", "postgresql:"].includes(url.protocol)) {
      throw new Error(`drill_allowlist_bad_protocol:${role}`);
    }
    if (!allowedHosts.includes(url.hostname)) {
      throw new Error(`drill_allowlist_host_rejected:${role}:${url.hostname}`);
    }
    if (!allowedDbs.includes(dbName)) {
      throw new Error(`drill_allowlist_database_rejected:${role}:${dbName}`);
    }
    if (
      /prod|live|clgwalamatch|proud-wind/i.test(url.hostname) ||
      /prod|live/i.test(dbName)
    ) {
      throw new Error(`drill_allowlist_production_marker:${role}`);
    }
    const identity = `${url.hostname}/${dbName}`;
    if (seen.has(identity)) throw new Error(`drill_allowlist_same_database:${role}`);
    seen.add(identity);
    const control = new URL(urls.control);
    if (control.hostname === url.hostname && control.pathname === url.pathname) {
      throw new Error(`drill_allowlist_control_database:${role}`);
    }
  }
}

async function build() {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL (control database) is required");
  const control = getDb();
  const names = {
    A: flag("node-a") ?? "neon-chatmesh-a2",
    B: flag("node-b") ?? "neon-chatmesh-a3b",
  };
  const urls = {
    A: flag("url-a") ?? process.env.CHAT_NEON_DATABASE_URL_2 ?? "",
    B: flag("url-b") ?? process.env.CHAT_NEON_DATABASE_URL_3B ?? "",
  };
  if (!urls.A || !urls.B)
    throw new Error(
      "node URLs are required (CHAT_NEON_DATABASE_URL_2 / CHAT_NEON_DATABASE_URL_3B)",
    );
  await assertDatabaseTargets({
    targets: [
      { label: "control", url: process.env.DATABASE_URL },
      { label: "A", url: urls.A },
      { label: "B", url: urls.B },
    ],
    operation: "dbmesh-failover",
  });
  const rows = await control.select().from(providerNodes);
  const rowA = rows.find((row) => row.name === names.A);
  const rowB = rows.find((row) => row.name === names.B);
  if (!rowA || !rowB) throw new Error(`registry nodes not found: ${names.A}, ${names.B}`);
  const adapterA = new DatabaseNodeAdapter({
    id: rowA.id,
    name: names.A,
    url: urls.A,
    maxPool: 4,
  });
  const adapterB = new DatabaseNodeAdapter({
    id: rowB.id,
    name: names.B,
    url: urls.B,
    maxPool: 4,
  });
  const mesh = new DatabaseMesh({ controlDb: control, nodes: [adapterA, adapterB] });
  return { control, mesh, adapterA, adapterB, nodeAId: rowA.id, nodeBId: rowB.id, names };
}

async function check() {
  const ctx = await build();
  try {
    const started = Date.now();
    const pingA = await ctx.adapterA.ping();
    const pingB = await ctx.adapterB.ping();
    const migrationA = await applyMigrationsToUrl(ctx.adapterA.url);
    const migrationB = await applyMigrationsToUrl(ctx.adapterB.url);
    const tables = async (adapter: DatabaseNodeAdapter) => {
      const rows = await adapter.sql<{ count: string }[]>`
        select count(*)::text as count from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE'
      `;
      return Number(rows[0]?.count ?? 0);
    };
    console.log(
      JSON.stringify(
        {
          action: "check",
          nodes: [
            {
              id: ctx.nodeAId,
              name: ctx.names.A,
              ping: pingA,
              migrations: migrationA,
              publicTables: await tables(ctx.adapterA),
            },
            {
              id: ctx.nodeBId,
              name: ctx.names.B,
              ping: pingB,
              migrations: migrationB,
              publicTables: await tables(ctx.adapterB),
            },
          ],
          durationMs: Date.now() - started,
        },
        null,
        2,
      ),
    );
  } finally {
    await ctx.adapterA.close();
    await ctx.adapterB.close();
  }
}

async function drill() {
  const controlUrl = process.env.DATABASE_URL ?? "";
  assertDrillAllowlist({
    A: flag("url-a") ?? process.env.CHAT_NEON_DATABASE_URL_2 ?? "",
    B: flag("url-b") ?? process.env.CHAT_NEON_DATABASE_URL_3B ?? "",
    control: controlUrl,
  });
  // Exclusive cross-process drill lock in the control database. Never run two
  // destructive drills (or a drill and an operator transfer) at the same time.
  const lockSql = postgres(controlUrl, { max: 1, connect_timeout: 10 });
  const lockConn = await lockSql.reserve();
  const [lockRow] = await lockConn<{ locked: boolean }[]>`
    select pg_try_advisory_lock(hashtextextended('chatmesh-dbmesh-drill', 0)) as locked
  `;
  if (!lockRow?.locked) {
    console.error("[drill] lock busy: another drill is running; refusing to start");
    lockConn.release();
    await lockSql.end({ timeout: 2 }).catch(() => undefined);
    process.exitCode = 3;
    return;
  }
  console.error(`[drill] lock acquired pid=${process.pid}`);
  let ctx: Awaited<ReturnType<typeof build>> | null = null;
  try {
    ctx = await build();
    await drillBody(ctx);
  } finally {
    if (ctx) {
      await ctx.adapterA.close();
      await ctx.adapterB.close();
    }
    await lockConn`select pg_advisory_unlock(hashtextextended('chatmesh-dbmesh-drill', 0))`.catch(
      () => undefined,
    );
    lockConn.release();
    await lockSql.end({ timeout: 2 }).catch(() => undefined);
    console.error("[drill] lock released");
  }
}

async function drillBody(ctx: Awaited<ReturnType<typeof build>>) {
  const suffix = randomUUID().slice(0, 8);
  const u1 = `drill-u1-${suffix}`;
  const u2 = `drill-u2-${suffix}`;
  const started = Date.now();
  const report: Record<string, unknown> = { action: "drill", suffix, nodes: ctx.names };
  try {
    const migA = await applyMigrationsToUrl(ctx.adapterA.url);
    const migB = await applyMigrationsToUrl(ctx.adapterB.url);
    report.migrations = { A: migA, B: migB };
    report.ping = { A: await ctx.adapterA.ping(), B: await ctx.adapterB.ping() };
    console.error(
      `[drill] migrations A=${migA.applied}/${migA.skipped} B=${migB.applied}/${migB.skipped} ping ok`,
    );

    await ctx.adapterA.db.insert(users).values([
      {
        id: u1,
        name: "Drill One",
        email: `${u1}@test.invalid`,
        ageVerifiedAt: new Date(),
      },
      {
        id: u2,
        name: "Drill Two",
        email: `${u2}@test.invalid`,
        ageVerifiedAt: new Date(),
      },
    ]);
    const [match] = await ctx.adapterA.db
      .insert(matches)
      .values({ userA: u1 < u2 ? u1 : u2, userB: u1 < u2 ? u2 : u1 })
      .returning({ id: matches.id });
    const matchId = match!.id;
    const partitionKey = DatabaseMesh.partitionForConversation(matchId);
    report.matchId = matchId;
    report.partitionKey = partitionKey;

    // 1-3. Conversation + 100 messages on Database A via actual mesh routing.
    await ctx.mesh.ensurePlacement(partitionKey, ctx.nodeAId, 1);
    await ctx.adapterA.setFenceEpoch(partitionKey, 1, "drill:init");
    await ctx.adapterA.db.transaction((tx) =>
      ensureConversation(tx, {
        matchId,
        userA: u1 < u2 ? u1 : u2,
        userB: u1 < u2 ? u2 : u1,
      }),
    );
    const acknowledged: string[] = [];
    for (let i = 1; i <= 100; i += 1) {
      const clientId = `drill-msg-${i}-${suffix}`;
      const result = await ctx.mesh.runOnWriter(partitionKey, (db) =>
        db.transaction((tx) =>
          appendMessage(tx, {
            matchId,
            senderId: u1,
            clientId,
            body: `message ${i}`,
            kind: "text",
          }),
        ),
      );
      if (result.status !== "created")
        throw new Error(`message ${i} not created: ${result.status}`);
      acknowledged.push(clientId);
    }
    const aRows = await ctx.adapterA.sql<{ seq: string; client_id: string }[]>`
      select sequence::text as seq, client_id from messages
      where match_id = ${matchId} order by messages.sequence
    `;
    const contiguous100 =
      aRows.length === 100 && aRows.every((row, i) => Number(row.seq) === i + 1);
    report.beforeTransfer = {
      rows: aRows.length,
      contiguous: contiguous100,
      uniqueClientIds: new Set(aRows.map((r) => r.client_id)).size,
    };

    // 4-8. Begin ownership transfer while a pre-transfer transaction holds FOR SHARE.
    const preTransfer = await ctx.adapterA.sql.reserve();
    await preTransfer.unsafe("begin");
    await preTransfer`select chatmesh_assert_writer_epoch(${partitionKey}, ${1}::bigint)`;
    await preTransfer`update users set name = name where id = ${u1}`;
    let transferSettled = false;
    const pendingClientId = `drill-pending-${suffix}`;
    let fencedWriterRejected = false;
    let pendingAttemptRejected = false;
    const transferPromise = ctx.mesh
      .transferOwnership({
        partitionKey,
        toNodeId: ctx.nodeBId,
        actor: "drill-operator",
        onAfterFence: async () => {
          try {
            await ctx.mesh.runOnWriter(partitionKey, (db) =>
              db.transaction((tx) =>
                appendMessage(tx, {
                  matchId,
                  senderId: u1,
                  clientId: `drill-during-fence-${suffix}`,
                  body: "must not be accepted after fence",
                  kind: "text",
                }),
              ),
            );
          } catch {
            fencedWriterRejected = true;
          }
          pendingAttemptRejected = await ctx.mesh
            .runOnWriter(partitionKey, (db) =>
              db.transaction((tx) =>
                appendMessage(tx, {
                  matchId,
                  senderId: u1,
                  clientId: pendingClientId,
                  body: "pending operation resumed after cutover",
                  kind: "text",
                }),
              ),
            )
            .then(
              () => false,
              () => true,
            );
        },
      })
      .finally(() => {
        transferSettled = true;
      });

    await sleep(250);
    const transferBlockedByPreTransferTx =
      !transferSettled && (await ctx.adapterA.readFenceEpoch(partitionKey)) === 1;
    await preTransfer.unsafe("commit");
    preTransfer.release();
    const transfer = await transferPromise;
    console.error(
      `[drill] transfer A->B ${transfer.state} epoch=${transfer.fromEpoch}->${transfer.toEpoch} rows=${transfer.rows} tables=${transfer.tables} checksums=${transfer.checksums} durationMs=${transfer.durationMs}`,
    );
    report.transfer = {
      state: transfer.state,
      fromEpoch: transfer.fromEpoch,
      toEpoch: transfer.toEpoch,
      tables: transfer.tables,
      rows: transfer.rows,
      checksums: transfer.checksums,
      durationMs: transfer.durationMs,
      blockedByPreTransferTx: transferBlockedByPreTransferTx,
      fencedWriterRejected,
      pendingAttemptRejected,
      transferId: transfer.transferId,
    };

    // 8-9. Resume pending operation on promoted database B.
    const placementAfter = await ctx.mesh.getPlacement(partitionKey);
    const retried = await ctx.mesh.runOnWriter(partitionKey, (db) =>
      db.transaction((tx) =>
        appendMessage(tx, {
          matchId,
          senderId: u1,
          clientId: pendingClientId,
          body: "pending operation resumed after cutover",
          kind: "text",
        }),
      ),
    );
    if (retried.status !== "created") throw new Error("pending retry not created");

    // 10-12. Verify ordering, dedupe, acknowledged messages and old writer rejection.
    const bRows = await ctx.adapterB.sql<{ seq: string; client_id: string }[]>`
      select sequence::text as seq, client_id from messages
      where match_id = ${matchId} order by messages.sequence
    `;
    const contiguous101 =
      bRows.length === 101 && bRows.every((row, i) => Number(row.seq) === i + 1);
    const bClientIds = bRows.map((row) => row.client_id);
    const allAcknowledgedPresent = acknowledged.every((id) => bClientIds.includes(id));
    const noDuplicates = new Set(bClientIds).size === 101;
    const attemptOldWrite = async (
      adapter: DatabaseNodeAdapter,
      epoch: number,
      clientId: string,
    ) => {
      try {
        await withWriterContext({ partitionKey, epoch }, () =>
          adapter.db.transaction((tx) =>
            appendMessage(tx, {
              matchId,
              senderId: u1,
              clientId,
              body: "conflicting old writer",
              kind: "text",
            }),
          ),
        );
        return false;
      } catch {
        return true;
      }
    };
    const oldEpoch1Rejected = await attemptOldWrite(
      ctx.adapterA,
      1,
      `drill-old-1-${suffix}`,
    );
    const oldEpoch2Rejected = await attemptOldWrite(
      ctx.adapterA,
      2,
      `drill-old-2-${suffix}`,
    );
    let fenceAdvanceRejected = false;
    try {
      await ctx.adapterA.setFenceEpoch(partitionKey, 2, "attacker");
    } catch {
      fenceAdvanceRejected = true;
    }
    const aCountAfterReject = await ctx.adapterA.sql<{ count: string }[]>`
      select count(*)::text as count from messages where match_id = ${matchId}
    `;
    console.error(
      `[drill] post-promotion rows=${bRows.length} contiguous=${contiguous101} oldRejected=${oldEpoch1Rejected && oldEpoch2Rejected}`,
    );
    report.afterPromotion = {
      writerNode:
        placementAfter?.writerNodeId === ctx.nodeBId ? "B" : placementAfter?.writerNodeId,
      ownershipEpoch: placementAfter?.ownershipEpoch,
      rowsOnB: bRows.length,
      contiguous: contiguous101,
      uniqueClientIds: new Set(bClientIds).size,
      allAcknowledgedPresent,
      noDuplicates,
      retriedSequence: retried.status === "created" ? retried.message.sequence : null,
      oldEpoch1Rejected,
      oldEpoch2Rejected,
      fenceAdvanceRejected,
      rowsOnAAfterReject: Number(aCountAfterReject[0]?.count ?? 0),
    };

    // 13. Recover Database A without split-brain (transfer back to A).
    const recover = await ctx.mesh.transferOwnership({
      partitionKey,
      toNodeId: ctx.nodeAId,
      actor: "drill-operator",
    });
    const placementRecovered = await ctx.mesh.getPlacement(partitionKey);
    const finalMessage = await ctx.mesh.runOnWriter(partitionKey, (db) =>
      db.transaction((tx) =>
        appendMessage(tx, {
          matchId,
          senderId: u2,
          clientId: `drill-after-recovery-${suffix}`,
          body: "after A recovery",
          kind: "text",
        }),
      ),
    );
    const bOldRejected = await attemptOldWrite(
      ctx.adapterB,
      recover.toEpoch,
      `drill-b-conflict-${suffix}`,
    );
    const aFinal = await ctx.adapterA.sql<{ seq: string; client_id: string }[]>`
      select sequence::text as seq, client_id from messages
      where match_id = ${matchId} order by messages.sequence
    `;
    console.error(
      `[drill] recovery back to A state=${recover.state} epoch=${recover.toEpoch} rowsOnA=${aFinal.length} durationMs=${recover.durationMs}`,
    );
    report.recovery = {
      state: recover.state,
      toEpoch: recover.toEpoch,
      durationMs: recover.durationMs,
      writerNode:
        placementRecovered?.writerNodeId === ctx.nodeAId
          ? "A"
          : placementRecovered?.writerNodeId,
      finalMessageSequence:
        finalMessage.status === "created" ? finalMessage.message.sequence : null,
      rowsOnA: aFinal.length,
      contiguousFinal:
        aFinal.length === 102 && aFinal.every((row, i) => Number(row.seq) === i + 1),
      uniqueFinalClientIds: new Set(aFinal.map((r) => r.client_id)).size,
      oldWriterBRejected: bOldRejected,
    };

    // Cross-partition inbox projection from authoritative rows.
    const projection = await ctx.mesh.rebuildInboxProjection(u1);
    report.inboxProjection = {
      entries: projection.length,
      published: projection.length > 0,
    };
    const deletion = await ctx.mesh.deleteAccountEverywhere(u1);
    report.crossPartitionDeletion = {
      ok: deletion.ok,
      nodes: deletion.nodes.map((n) => ({
        nodeId: n.nodeId,
        ok: n.ok,
        revokedLeases: n.revokedLeases,
        deletedSessions: n.deletedSessions,
      })),
    };

    const passed =
      contiguous100 &&
      transfer.state === "completed" &&
      transfer.fromEpoch === 1 &&
      transfer.toEpoch === 2 &&
      transferBlockedByPreTransferTx &&
      fencedWriterRejected &&
      pendingAttemptRejected &&
      placementAfter?.writerNodeId === ctx.nodeBId &&
      placementAfter?.ownershipEpoch === 2 &&
      contiguous101 &&
      allAcknowledgedPresent &&
      noDuplicates &&
      oldEpoch1Rejected &&
      oldEpoch2Rejected &&
      fenceAdvanceRejected &&
      Number(aCountAfterReject[0]?.count ?? 0) === 100 &&
      recover.state === "completed" &&
      recover.toEpoch === 4 &&
      placementRecovered?.writerNodeId === ctx.nodeAId &&
      finalMessage.status === "created" &&
      finalMessage.message.sequence === 102 &&
      aFinal.length === 102 &&
      bOldRejected &&
      deletion.ok;
    report.passed = passed;
    console.error(`[drill] result passed=${passed} elapsedMs=${Date.now() - started}`);
    report.durationMs = Date.now() - started;
    console.log(JSON.stringify(report, null, 2));
    if (!passed) process.exitCode = 1;
  } finally {
    await ctx.adapterA.close();
    await ctx.adapterB.close();
  }
}

async function main() {
  if (args.includes("--drill")) return drill();
  if (args.includes("--check")) return check();
  const ctx = await build();
  try {
    const partition = flag("partition");
    if (args.includes("--ensure")) {
      if (!partition) throw new Error("--partition is required");
      const writer = (flag("writer") ?? "A").toUpperCase();
      const writerId =
        writer === "A" ? ctx.nodeAId : writer === "B" ? ctx.nodeBId : writer;
      const placement = await ctx.mesh.ensurePlacement(
        partition,
        writerId,
        Number(flag("epoch") ?? 1),
      );
      console.log(JSON.stringify({ action: "ensure", placement }, null, 2));
    } else if (args.includes("--transfer")) {
      if (!partition) throw new Error("--partition is required");
      const to = (flag("to") ?? "B").toUpperCase();
      const toId = to === "A" ? ctx.nodeAId : to === "B" ? ctx.nodeBId : to;
      const result = await ctx.mesh.transferOwnership({
        partitionKey: partition,
        toNodeId: toId,
        actor: flag("actor") ?? "dbmesh-operator",
      });
      console.log(JSON.stringify({ action: "transfer", result }, null, 2));
    } else if (args.includes("--rollback")) {
      if (!partition) throw new Error("--partition is required");
      const placement = await ctx.mesh.rollbackTransfer({
        partitionKey: partition,
        actor: flag("actor") ?? "dbmesh-operator",
      });
      console.log(JSON.stringify({ action: "rollback", placement }, null, 2));
    } else if (args.includes("--status")) {
      if (!partition) throw new Error("--partition is required");
      const placement = await ctx.mesh.getPlacement(partition);
      const transfers = placement ? await ctx.mesh.recentTransfers(partition) : [];
      console.log(
        JSON.stringify(
          { action: "status", placement, recentTransfers: transfers },
          null,
          2,
        ),
      );
    } else if (args.includes("--route")) {
      const conversationId = positionalAfter("route");
      if (!conversationId) throw new Error("--route <conversationId> is required");
      const route = await ctx.mesh.routeConversation(conversationId);
      console.log(JSON.stringify({ action: "route", conversationId, ...route }, null, 2));
    } else {
      console.log(
        "usage: --check | --route <id> | --status --partition=<key> | --ensure --partition=<key> --writer=A|B | --transfer --partition=<key> --to=A|B | --rollback --partition=<key> | --drill",
      );
      process.exitCode = 2;
    }
  } finally {
    await ctx.adapterA.close();
    await ctx.adapterB.close();
  }
}

main()
  .then(() => {
    // Close idle control pool so one-shot CLI exits.
    setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
  })
  .catch((error) => {
    console.error(
      "dbmesh-failover failed:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
