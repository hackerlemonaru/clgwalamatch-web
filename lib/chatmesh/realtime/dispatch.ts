import { randomUUID } from "node:crypto";
import { withDbFeature } from "@/lib/db/metrics";
import { withPerf, recordPerf } from "@/lib/chatmesh/observability/perf";
import {
  currentRequestTrace,
  recordBackgroundDispatch,
  recordDispatchContention,
} from "@/lib/chatmesh/observability/request-trace";
import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import {
  databasePlacements,
  matches,
  outboxDeliveries,
  outboxEvents,
  providerNodes,
} from "@/lib/db/schema";
import { claimOutboxBatch } from "@/lib/chatmesh/core/chat";
import {
  meshAppRoutingEnabled,
  meshNodeDatabases,
} from "@/lib/chatmesh/dbmesh/app-router";
import { DatabaseMesh } from "@/lib/chatmesh/dbmesh/mesh";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";
import {
  admissionRank,
  combineAdmission,
  prefersOtherProvider,
  worstUsageRatio,
} from "@/lib/chatmesh/quota/engine";
import { logger } from "@/lib/observability/logger";
import { userChannel } from "./channels";
import { publisherForNode, type HintPublisher } from "./adapters";
import type { RealtimeHintPayload } from "./client-types";
import { countActiveRealtimeSessions, providersForUser } from "./session";
import { recordProviderDelivery } from "@/lib/chatmesh/infra/provider-metrics";
import { incrementUsageCounter, USAGE_DIMENSIONS } from "@/lib/chatmesh/quota/counters";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Best-effort durable usage counter write; never fails a publish. */
async function countProviderUsage(
  db: ReturnType<typeof getDb>,
  nodeId: string | null,
  dimension: string,
  amount = 1,
): Promise<void> {
  if (!nodeId || !UUID_RE.test(nodeId)) return;
  try {
    await incrementUsageCounter(db, { nodeId, dimension, amount });
  } catch (error) {
    logger.warn("usage_counter_failed", { nodeId, dimension, error: String(error) });
  }
}

/**
 * Bounded retention for disposable realtime notification hints only. Published
 * hints and stale unleased pending/leased hints older than the cutoff are
 * deleted (outbox_deliveries cascades). Durable tables such as messages,
 * message_events, conversation_inbox, deletion_jobs and moderation rows are
 * never touched.
 */
export async function pruneNotificationHints(
  db: ReturnType<typeof getDb>,
  cutoff: Date = new Date(Date.now() - 7 * 86_400_000),
): Promise<number> {
  const cut = cutoff.toISOString();
  const rows = await db
    .delete(outboxEvents)
    .where(
      sql`(
        (${outboxEvents.status} = 'published' and ${outboxEvents.publishedAt} <= ${cut}::timestamptz)
        or (
          ${outboxEvents.status} in ('pending', 'leased')
          and ${outboxEvents.createdAt} <= ${cut}::timestamptz
          and (${outboxEvents.leaseUntil} is null or ${outboxEvents.leaseUntil} <= now())
        )
      )`,
    )
    .returning({ id: outboxEvents.id });
  return rows.length;
}

export type DispatchResult = {
  claimed: number;
  published: number;
  failed: number;
  adapters: number;
  skippedDestinations: number;
  deliveries: number;
  coalesced?: boolean;
};

type PublisherCacheEntry = { publisher: HintPublisher; expiresAt: number };
const globalForPublishers = globalThis as unknown as {
  __cwmPublisherCache?: Map<string, PublisherCacheEntry>;
};
function publisherCache(): Map<string, PublisherCacheEntry> {
  if (!globalForPublishers.__cwmPublisherCache) {
    globalForPublishers.__cwmPublisherCache = new Map();
  }
  return globalForPublishers.__cwmPublisherCache;
}

export type ActivePublisher = {
  nodeId: string;
  name: string;
  priority: number;
  admissionRank: number;
  worstUsage: number;
  publisher: HintPublisher;
};

/**
 * Eligible realtime publishers ordered by safety then priority. Registry rows
 * are authoritative: only owner-approved, verified, healthy/warning realtime
 * nodes with fresh acceptable quota receive work. Realtime sessions decide
 * which of these publishers actually need a hint.
 */
export async function activePublisherEntries(): Promise<ActivePublisher[]> {
  const db = getDb();
  const nodes = await db.select().from(providerNodes);
  if (nodes.length === 0) return [];

  const candidates = nodes
    .filter(
      (node) =>
        node.roles.includes("realtime") &&
        node.ownerApproved &&
        node.verifiedAt !== null &&
        (node.state === "healthy" || node.state === "warning"),
    )
    .sort((a, b) => b.priority - a.priority);
  if (candidates.length === 0) return [];

  const candidateIds = candidates.map((node) => node.id);
  const [quotaEntries, telemetryRaw] = await Promise.all([
    Promise.all(
      candidates.map(async (node) => ({
        id: node.id,
        assessments: await latestQuotaAssessments(db, node.id),
      })),
    ),
    db.execute(sql`
      select distinct on (node_id) node_id, captured_at, payload
      from node_telemetry
      where node_id in (${sql.join(
        candidateIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      order by node_id, captured_at desc
    `),
  ]);
  const telemetryRows = (
    Array.isArray(telemetryRaw)
      ? telemetryRaw
      : ((telemetryRaw as unknown as { rows?: unknown[] }).rows ?? [])
  ) as Array<{
    node_id: string;
    captured_at: Date | string;
    payload: Record<string, unknown>;
  }>;
  const quota = new Map(quotaEntries.map((entry) => [entry.id, entry.assessments]));
  const telemetry = new Map<
    string,
    { capturedAt: Date; payload: Record<string, unknown> }
  >();
  for (const row of telemetryRows) {
    telemetry.set(row.node_id, {
      capturedAt: new Date(row.captured_at),
      payload: row.payload ?? {},
    });
  }

  const cache = publisherCache();
  const out: ActivePublisher[] = [];
  const seen = new Set<string>();
  for (const node of candidates) {
    const assessments = quota.get(node.id) ?? [];
    const level = combineAdmission(assessments);
    if (level === "decline" || level === "drain" || level === "stop") continue;
    const recent = telemetry.get(node.id);
    if (recent && Date.now() - recent.capturedAt.getTime() <= 5 * 60_000) {
      const nova = recent.payload.nova as Record<string, unknown> | undefined;
      const network = recent.payload.network as Record<string, unknown> | undefined;
      if (
        nova?.deferOptionalJobs === true ||
        nova?.reduceNewWorkloads === true ||
        network?.gatewayReachable === false
      ) {
        continue;
      }
    }
    const cacheKey = `${node.id}:${node.version}:${node.name}:${node.endpoint ?? ""}`;
    let publisher: HintPublisher | null = null;
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      publisher = cached.publisher;
    } else {
      publisher = publisherForNode({
        kind: node.kind,
        name: node.name,
        secretRef: node.secretRef,
        endpoint: node.endpoint,
        config: node.config,
      });
      if (publisher) {
        cache.set(cacheKey, { publisher, expiresAt: Date.now() + 5 * 60_000 });
        while (cache.size > 64) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
      }
    }
    if (publisher && !seen.has(node.id)) {
      seen.add(node.id);
      out.push({
        nodeId: node.id,
        name: publisher.name,
        priority: node.priority,
        admissionRank: admissionRank(level, prefersOtherProvider(assessments)),
        worstUsage: worstUsageRatio(assessments),
        publisher,
      });
    }
  }
  out.sort(
    (a, b) =>
      a.admissionRank - b.admissionRank ||
      a.worstUsage - b.worstUsage ||
      b.priority - a.priority ||
      a.name.localeCompare(b.name),
  );
  return out;
}

/** Backward-compatible list of eligible publishers (ordered by safety/priority). */
export async function activePublishers(): Promise<HintPublisher[]> {
  return (await activePublisherEntries()).map((entry) => entry.publisher);
}

function backoffMs(attempts: number): number {
  return Math.min(5 * 60_000, 1000 * 2 ** Math.min(8, Math.max(0, attempts - 1)));
}

/**
 * Session-aware target resolution (B51, Task 3).
 *
 * - One personal notification channel per recipient user; no conversation
 *   channels are created or published by dispatch.
 * - Offline users get NO publication; they recover through durable cursor sync.
 * - Only providers currently serving a live session for the recipient receive
 *   the hint.
 * - When the caller injects publishers (tests/simulator), every injected
 *   publisher gets the recipient's user channel.
 */
async function resolveTargets(input: {
  conversationId: string | null;
  recipientId: string | null;
  entries: ActivePublisher[];
  injected: boolean;
}): Promise<{ publisher: HintPublisher; channel: string; nodeId: string | null }[]> {
  if (input.entries.length === 0) return [];

  if (input.injected) {
    let recipientIds: string[] = input.recipientId ? [input.recipientId] : [];
    if (recipientIds.length === 0 && input.conversationId) {
      const [match] = await getDb()
        .select({ userA: matches.userA, userB: matches.userB })
        .from(matches)
        .where(eq(matches.id, input.conversationId))
        .limit(1);
      if (match) recipientIds = [match.userA, match.userB];
    }
    const out: { publisher: HintPublisher; channel: string; nodeId: string | null }[] =
      [];
    for (const entry of input.entries) {
      for (const userId of recipientIds) {
        out.push({
          publisher: entry.publisher,
          channel: userChannel(userId),
          nodeId: UUID_RE.test(entry.nodeId) ? entry.nodeId : null,
        });
      }
    }
    return out;
  }

  const db = getDb();
  const activeTotal = await countActiveRealtimeSessions(db);
  if (activeTotal === 0) return [];

  let recipientIds: string[] = input.recipientId ? [input.recipientId] : [];
  if (recipientIds.length === 0 && input.conversationId) {
    const [match] = await db
      .select({ userA: matches.userA, userB: matches.userB })
      .from(matches)
      .where(eq(matches.id, input.conversationId))
      .limit(1);
    if (match) recipientIds = [match.userA, match.userB];
  }
  const allowedNodes = new Map(input.entries.map((entry) => [entry.nodeId, entry]));
  const targets: { publisher: HintPublisher; channel: string; nodeId: string | null }[] =
    [];
  const seen = new Set<string>();
  for (const userId of recipientIds) {
    const channel = userChannel(userId);
    for (const nodeId of await providersForUser(db, userId)) {
      const entry = allowedNodes.get(nodeId);
      if (!entry) continue;
      const key = `${entry.publisher.name}|${channel}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ publisher: entry.publisher, channel, nodeId: entry.nodeId });
    }
  }
  return targets;
}

async function leaseStillOwned(
  db: ReturnType<typeof getDb>,
  outboxId: string,
  leaseToken: string | null,
  status: "pending" | "leased",
): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .select({ id: outboxEvents.id })
    .from(outboxEvents)
    .where(
      and(
        eq(outboxEvents.id, outboxId),
        eq(outboxEvents.status, status),
        leaseToken
          ? eq(outboxEvents.leaseToken, leaseToken)
          : sql`${outboxEvents.leaseToken} is null`,
        gt(outboxEvents.leaseUntil, now),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Drains pending outbox rows with per-destination delivery tracking.
 *
 * B49: the worker re-checks lease ownership immediately before every external
 * publication; an expired worker stops publishing instead of doing
 * unnecessary work and failing the final update.
 * B50: destination rows are claimed with the worker's lease token before
 * publishing and updates are conditional on that claim. Hints carry an
 * idempotency key; external side effects remain at-least-once.
 */
/**
 * Releases a leased notification hint back to pending with backoff. If a newer
 * pending hint for the same recipient already exists (a message arrived while
 * this row was leased), the older hint is marked published/superseded instead
 * of violating the one-pending-hint-per-recipient unique index. Notification
 * hints carry no durable work; canonical messages/events/inbox stay intact.
 */
function resultRows(value: unknown): Array<Record<string, unknown>> {
  return (
    Array.isArray(value) ? value : ((value as { rows?: unknown[] } | null)?.rows ?? [])
  ) as Array<Record<string, unknown>>;
}

async function releaseHint(
  db: ReturnType<typeof getDb>,
  rowId: string,
  leaseToken: string | null,
  lastError: string,
  availableAt: Date,
): Promise<"pending" | "published" | null> {
  return db.transaction(async (tx) => {
    const locked = resultRows(
      await tx.execute(sql`
        select id, dedupe_key, created_at
        from outbox_events
        where id = ${rowId}::uuid
          and status = 'leased'
          and (
            lease_token = ${leaseToken}::uuid
            or (${leaseToken}::uuid is null and lease_token is null)
          )
        for update
      `),
    )[0];
    if (!locked) return null;
    const dedupeKey = typeof locked.dedupe_key === "string" ? locked.dedupe_key : null;
    if (dedupeKey) {
      // A newer pending hint (created while this row was leased) wins: mark
      // this stale row published/superseded instead of retrying old data.
      const newer = resultRows(
        await tx.execute(sql`
          select 1 from outbox_events
          where dedupe_key = ${dedupeKey}
            and status = 'pending'
            and id <> ${rowId}::uuid
            and (
              created_at > ${locked.created_at as Date}
              or (created_at = ${locked.created_at as Date} and id > ${rowId}::uuid)
            )
          limit 1
        `),
      );
      if (newer.length > 0) {
        await tx.execute(sql`
          update outbox_events
          set status = 'published', published_at = now(), lease_until = null,
              lease_token = null, last_error = 'superseded_by_newer_hint'
          where id = ${rowId}::uuid
        `);
        return "published" as const;
      }
      // Supersede older pending hints for the same recipient; this row is now
      // the newest coalesced watermark and will replace them atomically.
      await tx.execute(sql`
        update outbox_events p
        set status = 'published', published_at = now(), lease_until = null,
            lease_token = null, last_error = 'superseded_by_newer_hint'
        where p.dedupe_key = ${dedupeKey}
          and p.status = 'pending'
          and p.id <> ${rowId}::uuid
          and (
            p.created_at < ${locked.created_at as Date}
            or (p.created_at = ${locked.created_at as Date} and p.id < ${rowId}::uuid)
          )
      `);
    }
    const updated = resultRows(
      await tx.execute(sql`
        update outbox_events
        set status = 'pending', lease_until = null, lease_token = null,
            last_error = ${lastError}, available_at = ${availableAt.toISOString()}::timestamptz
        where id = ${rowId}::uuid and status = 'leased'
        returning status
      `),
    )[0];
    return updated?.status === "pending" ? "pending" : null;
  });
}

async function dispatchOutboxInternal(
  options: {
    limit?: number;
    publishers?: HintPublisher[];
  } = {},
  nodeDb?: ReturnType<typeof getDb>,
  ownedPartitions?: Set<string>,
): Promise<DispatchResult> {
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const injected = Boolean(options.publishers);
  const db = nodeDb ?? getDb();
  let entries: ActivePublisher[];
  if (options.publishers) {
    entries = options.publishers.map((publisher, index) => ({
      nodeId: `injected:${index}`,
      name: publisher.name,
      priority: 100 - index,
      admissionRank: 0,
      worstUsage: 0,
      publisher,
    }));
  } else {
    try {
      entries = await activePublisherEntries();
    } catch (error) {
      logger.warn("outbox_publishers_unavailable", { error: String(error) });
      entries = [];
    }
    // No eligible realtime provider or no live session anywhere: do not claim
    // and churn pending hints. Offline recipients already have canonical
    // events/inbox and one coalesced pending hint per recipient at most.
    if (entries.length === 0) {
      return {
        claimed: 0,
        published: 0,
        failed: 0,
        adapters: 0,
        skippedDestinations: 0,
        deliveries: 0,
      };
    }
    // Sessions live in the control database even when outbox rows are claimed
    // on a mesh partition node. Counting on `db` (nodeDb) returned 0 in mesh
    // mode and silently stopped every realtime hint (no message, receipt or
    // typing delivery until cursor polling).
    const activeTotal = await countActiveRealtimeSessions(getDb());
    if (activeTotal === 0) {
      return {
        claimed: 0,
        published: 0,
        failed: 0,
        adapters: 0,
        skippedDestinations: 0,
        deliveries: 0,
      };
    }
  }

  const rows = await claimOutboxBatch(
    limit,
    nodeDb,
    ownedPartitions
      ? (row) =>
          !row.conversationId ||
          ownedPartitions.has(DatabaseMesh.partitionForConversation(row.conversationId))
      : undefined,
    ownedPartitions ? [...ownedPartitions] : undefined,
  );
  if (rows.length === 0) {
    return {
      claimed: 0,
      published: 0,
      failed: 0,
      adapters: 0,
      skippedDestinations: 0,
      deliveries: 0,
    };
  }

  // No eligible provider: release the whole claimed batch with backoff in one
  // set-based update instead of re-checking/releasing each row separately.
  if (entries.length === 0) {
    const ids = rows.map((row) => row.id);
    const tokens = rows
      .map((row) => row.leaseToken)
      .filter((token): token is string => typeof token === "string");
    const updated = await db
      .update(outboxEvents)
      .set({
        status: "pending",
        leaseUntil: null,
        leaseToken: null,
        lastError: "no_eligible_realtime_provider",
        availableAt: sql`now() + (least(300000, 1000 * power(2, least(8, greatest(0, ${outboxEvents.attempts})))) * interval '1 millisecond')`,
      })
      .where(
        and(
          inArray(outboxEvents.id, ids),
          eq(outboxEvents.status, "leased"),
          tokens.length > 0
            ? inArray(outboxEvents.leaseToken, tokens)
            : sql`${outboxEvents.leaseToken} is null`,
        ),
      )
      .returning({ id: outboxEvents.id });
    return {
      claimed: rows.length,
      published: 0,
      failed: updated.length,
      adapters: 0,
      skippedDestinations: 0,
      deliveries: 0,
    };
  }

  let published = 0;
  let failed = 0;
  let skippedDestinations = 0;
  let deliveries = 0;
  const concurrency = Math.min(
    16,
    Math.max(1, Number(process.env.OUTBOX_CONCURRENCY ?? 8) || 8),
  );
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const row = rows[index];
      if (!row) return;
      const leaseToken =
        (row as typeof row & { leaseToken?: string | null }).leaseToken ?? null;
      const payload = row.payload as Record<string, unknown>;
      const conversationId =
        row.conversationId ??
        (typeof payload.conversationId === "string" ? payload.conversationId : null);
      const seq = typeof payload.sequence === "number" ? payload.sequence : 0;
      const recipientId =
        typeof payload.recipientId === "string" ? payload.recipientId : null;
      const idempotencyKey = `${row.id}:${typeof payload.eventId === "string" ? payload.eventId : row.id}`;

      if (!(await leaseStillOwned(db, row.id, leaseToken, "leased"))) {
        // Lease was lost before any external side effect: stop quietly.
        continue;
      }

      const hint: RealtimeHintPayload = {
        v: 1,
        kind: "sync",
        conversationId: conversationId ?? undefined,
        seq,
        at: new Date().toISOString(),
        idempotencyKey,
      };
      const targets = await withPerf("provider_routing", () =>
        resolveTargets({
          conversationId,
          recipientId,
          entries,
          injected,
        }),
      );
      if (targets.length === 0) {
        // Offline recipient or no serving session: no external publication.
        // Keep the single coalesced pending hint for later (bounded retention)
        // instead of creating/marking one published row per event. Durable
        // cursor sync recovers all missed events when the client returns.
        skippedDestinations += 1;
        await releaseHint(
          db,
          row.id,
          leaseToken,
          "recipient_offline",
          new Date(Date.now() + backoffMs(row.attempts)),
        );
        continue;
      }

      const targetKeys = targets.map(
        (target) => `${target.publisher.name}|${target.channel}`,
      );
      await db
        .insert(outboxDeliveries)
        .values(
          targets.map((target) => ({
            outboxId: row.id,
            target: `${target.publisher.name}|${target.channel}`,
            idempotencyKey,
          })),
        )
        .onConflictDoNothing();

      const failures: string[] = [];
      await Promise.all(
        targets.map(async (target) => {
          const targetKey = `${target.publisher.name}|${target.channel}`;
          const now = new Date();
          // Destination-level claim (B50): only one worker may publish this
          // destination at a time, and delivered rows are never re-claimed.
          const claimed = await db
            .update(outboxDeliveries)
            .set({
              claimedBy: leaseToken as never,
              claimedUntil: new Date(now.getTime() + 60_000),
              attempts: sql`${outboxDeliveries.attempts} + 1`,
              updatedAt: now,
            })
            .where(
              and(
                eq(outboxDeliveries.outboxId, row.id),
                eq(outboxDeliveries.target, targetKey),
                inArray(outboxDeliveries.status, ["pending", "failed"]),
                or(
                  isNull(outboxDeliveries.claimedUntil),
                  lte(outboxDeliveries.claimedUntil, now),
                ),
              ),
            )
            .returning({ id: outboxDeliveries.id, attempts: outboxDeliveries.attempts });
          if (claimed.length === 0) {
            const [existing] = await db
              .select({ status: outboxDeliveries.status })
              .from(outboxDeliveries)
              .where(
                and(
                  eq(outboxDeliveries.outboxId, row.id),
                  eq(outboxDeliveries.target, targetKey),
                ),
              )
              .limit(1);
            if (existing?.status !== "delivered") {
              failures.push(`${targetKey}: not_claimed`);
            }
            return;
          }

          // Re-check the parent lease immediately before publishing (B49).
          if (!(await leaseStillOwned(db, row.id, leaseToken, "leased"))) {
            await db
              .update(outboxDeliveries)
              .set({ claimedBy: null, claimedUntil: null, updatedAt: new Date() })
              .where(
                and(
                  eq(outboxDeliveries.outboxId, row.id),
                  eq(outboxDeliveries.target, targetKey),
                  leaseToken
                    ? eq(outboxDeliveries.claimedBy, leaseToken as never)
                    : sql`${outboxDeliveries.claimedBy} is null`,
                ),
              );
            failures.push(`${targetKey}: lease_lost`);
            return;
          }

          const operatorNodeId = target.nodeId;
          const publishAttempts = Number(claimed[0]?.attempts ?? 1);
          await countProviderUsage(
            db,
            operatorNodeId,
            USAGE_DIMENSIONS.publishOperations,
          );
          if (publishAttempts > 1) {
            await countProviderUsage(db, operatorNodeId, USAGE_DIMENSIONS.publishRetries);
          }
          const publishStartedAt = Date.now();
          try {
            await target.publisher.publish(target.channel, "hint", hint, idempotencyKey);
            deliveries += 1;
            await countProviderUsage(
              db,
              operatorNodeId,
              USAGE_DIMENSIONS.deliveryOperations,
            );
            recordProviderDelivery(target.publisher.name, {
              ok: true,
              latencyMs: Date.now() - publishStartedAt,
            });
            recordPerf("provider_publish", {
              ms: Date.now() - publishStartedAt,
              ok: true,
            });
            await db
              .update(outboxDeliveries)
              .set({
                status: "delivered",
                deliveredAt: new Date(),
                lastError: null,
                claimedBy: null,
                claimedUntil: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(outboxDeliveries.outboxId, row.id),
                  eq(outboxDeliveries.target, targetKey),
                  leaseToken
                    ? eq(outboxDeliveries.claimedBy, leaseToken as never)
                    : sql`${outboxDeliveries.claimedBy} is null`,
                ),
              );
          } catch (error) {
            const message = String(error).slice(0, 180);
            await countProviderUsage(
              db,
              operatorNodeId,
              USAGE_DIMENSIONS.publishFailures,
            );
            if (/_(401|403|429)\b|\.(401|403|429)\b/.test(message)) {
              await countProviderUsage(
                db,
                operatorNodeId,
                USAGE_DIMENSIONS.providerRejections,
              );
            }
            recordProviderDelivery(target.publisher.name, {
              ok: false,
              latencyMs: Date.now() - publishStartedAt,
              error: message,
            });
            recordPerf("provider_publish", {
              ms: Date.now() - publishStartedAt,
              ok: false,
            });
            failures.push(`${targetKey}: ${message}`);
            await db
              .update(outboxDeliveries)
              .set({
                status: "failed",
                lastError: message,
                claimedBy: null,
                claimedUntil: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(outboxDeliveries.outboxId, row.id),
                  eq(outboxDeliveries.target, targetKey),
                  leaseToken
                    ? eq(outboxDeliveries.claimedBy, leaseToken as never)
                    : sql`${outboxDeliveries.claimedBy} is null`,
                ),
              );
          }
        }),
      );

      // Confirm against persisted destination state so another worker's
      // successful delivery is never treated as our failure.
      const currentDeliveries = await db
        .select({ target: outboxDeliveries.target, status: outboxDeliveries.status })
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxId, row.id));
      const incomplete = targetKeys.filter((key) => {
        const delivery = currentDeliveries.find((item) => item.target === key);
        return delivery?.status !== "delivered";
      });
      const ok = failures.length === 0 && incomplete.length === 0;
      const leaseWhere = leaseToken
        ? and(eq(outboxEvents.id, row.id), eq(outboxEvents.leaseToken, leaseToken))
        : and(eq(outboxEvents.id, row.id), eq(outboxEvents.status, "leased"));

      if (ok) {
        const updated = await db
          .update(outboxEvents)
          .set({
            status: "published",
            publishedAt: new Date(),
            leaseUntil: null,
            leaseToken: null,
            lastError: null,
            availableAt: sql`now()`,
          })
          .where(and(leaseWhere, eq(outboxEvents.status, "leased")))
          .returning({ id: outboxEvents.id });
        if (updated.length > 0) published += 1;
      } else {
        const released = await releaseHint(
          db,
          row.id,
          leaseToken,
          (failures.join("; ") || "incomplete_delivery").slice(0, 500),
          new Date(Date.now() + backoffMs(row.attempts + 1)),
        );
        if (released === "pending") failed += 1;
      }
    }
  });
  await Promise.all(workers);

  return {
    claimed: rows.length,
    published,
    failed,
    adapters: entries.length,
    skippedDestinations,
    deliveries,
  };
}

function emptyDispatchResult(coalesced: boolean): DispatchResult {
  return {
    claimed: 0,
    published: 0,
    failed: 0,
    adapters: 0,
    skippedDestinations: 0,
    deliveries: 0,
    ...(coalesced ? { coalesced: true } : {}),
  };
}

const DISPATCH_LEASE_NAME = "outbox_global";
// B116: a serverless invocation frozen before finally{} leaves this row in
// place. Keep the coordination lease short so a leaked lease delays hints by
// at most ~10s; row-level leases and destination claims still prevent
// duplicate publication if two sweeps overlap.
export const DISPATCH_LEASE_MS = Math.max(
  5_000,
  Math.min(15_000, Number(process.env.OUTBOX_DISPATCH_LEASE_MS ?? 10_000) || 10_000),
);
const globalForDispatch = globalThis as unknown as {
  __cwmDispatchInFlight?: Promise<DispatchResult>;
};

async function acquireOutboxDispatchLease(
  control: ReturnType<typeof getDb>,
  holder: string,
): Promise<boolean> {
  const rows = resultRows(
    await control.execute(sql`
      insert into outbox_dispatch_leases (lease_name, holder, acquired_at, expires_at)
      values (${DISPATCH_LEASE_NAME}, ${holder}, now(),
              now() + (${DISPATCH_LEASE_MS} * interval '1 millisecond'))
      on conflict (lease_name) do update
        set holder = excluded.holder,
            acquired_at = now(),
            expires_at = excluded.expires_at
        where outbox_dispatch_leases.expires_at <= now()
      returning holder
    `),
  );
  return rows.length > 0;
}

async function releaseOutboxDispatchLease(
  control: ReturnType<typeof getDb>,
  holder: string,
): Promise<void> {
  await control.execute(sql`
    delete from outbox_dispatch_leases
    where lease_name = ${DISPATCH_LEASE_NAME} and holder = ${holder}
  `);
}

/**
 * B93 distributed coordination:
 * - one in-process in-flight promise coalesces concurrent after() calls;
 * - one short-lived database lease bounds concurrent sweeps across serverless
 *   instances; expired leases recover automatically after DISPATCH_LEASE_MS;
 * - row-level outbox leases still provide at-least-once delivery safety;
 * - the 15-minute Cloudflare cron remains only crash recovery, never the
 *   normal delivery path.
 */
export async function dispatchOutbox(
  options: {
    limit?: number;
    publishers?: HintPublisher[];
  } = {},
): Promise<DispatchResult> {
  if (options.publishers) {
    return withPerf("background_dispatch", () => dispatchOutboxInternal(options));
  }
  if (globalForDispatch.__cwmDispatchInFlight) {
    recordPerf("dispatch_coalesced_inprocess", { ms: 0, ok: true });
    recordDispatchContention(currentRequestTrace());
    return emptyDispatchResult(true);
  }
  const run = (async (): Promise<DispatchResult> => {
    const holder = randomUUID();
    const control = getDb();
    let acquired = false;
    try {
      acquired = await withPerf("outbox_coordination_acquire", () =>
        acquireOutboxDispatchLease(control, holder),
      );
    } catch (error) {
      // Fresh databases should have the migration, but a missing coordination
      // table must not stop normal delivery; it only loses the amplification
      // bound, while row leases still prevent duplicate publication.
      logger.warn("outbox_coordination_unavailable", {
        error: String(error).slice(0, 160),
      });
      acquired = true;
    }
    if (!acquired) {
      recordPerf("dispatch_coalesced_distributed", { ms: 0, ok: true });
      recordDispatchContention(currentRequestTrace());
      return emptyDispatchResult(true);
    }
    try {
      const dispatchStarted = performance.now();
      try {
        return await withPerf("background_dispatch", () => dispatchOutboxCore(options));
      } finally {
        recordBackgroundDispatch(
          currentRequestTrace(),
          performance.now() - dispatchStarted,
        );
      }
    } finally {
      if (acquired) {
        await withPerf("outbox_coordination_release", async () => {
          try {
            await releaseOutboxDispatchLease(control, holder);
          } catch (error) {
            logger.warn("outbox_coordination_release_failed", {
              error: String(error).slice(0, 160),
            });
          }
        });
      }
    }
  })();
  globalForDispatch.__cwmDispatchInFlight = run;
  try {
    return await run;
  } finally {
    if (globalForDispatch.__cwmDispatchInFlight === run) {
      delete globalForDispatch.__cwmDispatchInFlight;
    }
  }
}

async function dispatchOutboxCore(
  options: {
    limit?: number;
    publishers?: HintPublisher[];
  } = {},
): Promise<DispatchResult> {
  if (!meshAppRoutingEnabled() || options.publishers) {
    return dispatchOutboxInternal(options);
  }
  const total: DispatchResult = emptyDispatchResult(false);
  const control = getDb();
  const placements = await control
    .select({
      partitionKey: databasePlacements.partitionKey,
      writerNodeId: databasePlacements.writerNodeId,
      migrationState: databasePlacements.migrationState,
    })
    .from(databasePlacements);
  let processed = 0;
  for (const node of await meshNodeDatabases()) {
    const owned = new Set(
      placements
        .filter((p) => p.writerNodeId === node.nodeId && p.migrationState === "steady")
        .map((p) => p.partitionKey),
    );
    try {
      // Only claim rows on the node that owns the conversation partition;
      // standby replicas never publish duplicate hints.
      const result = await dispatchOutboxInternal(
        options,
        node.db as unknown as ReturnType<typeof getDb>,
        owned,
      );
      total.claimed += result.claimed;
      total.published += result.published;
      total.failed += result.failed;
      total.adapters = Math.max(total.adapters, result.adapters);
      total.skippedDestinations += result.skippedDestinations;
      total.deliveries += result.deliveries;
      processed += 1;
    } catch (error) {
      logger.warn("outbox_partition_dispatch_failed", {
        nodeId: node.nodeId,
        error: String(error).slice(0, 200),
      });
    }
  }
  if (processed === 0 && placements.length > 0) {
    logger.error("outbox_no_reachable_partition", { placements: placements.length });
  }
  return total;
}

/**
 * Immediate user-channel hint (e.g. incoming call). Session-aware: published
 * only through providers currently serving that user, never to every account
 * and never for an offline user.
 */
export async function publishUserHint(
  userId: string,
  data: { kind: "call"; callId?: string },
): Promise<void> {
  const entries = await activePublisherEntries();
  if (entries.length === 0) return;
  const db = getDb();
  const activeTotal = await countActiveRealtimeSessions(db);
  if (activeTotal === 0) return;
  const nodeIds = new Set(await providersForUser(db, userId));
  const targets = entries.filter((entry) => nodeIds.has(entry.nodeId));
  if (targets.length === 0) return;
  const payload: RealtimeHintPayload = {
    v: 1,
    kind: data.kind,
    at: new Date().toISOString(),
  };
  const channel = userChannel(userId);
  await Promise.allSettled(
    targets.map(async (entry) => {
      const nodeId = UUID_RE.test(entry.nodeId) ? entry.nodeId : null;
      await countProviderUsage(db, nodeId, USAGE_DIMENSIONS.publishOperations);
      try {
        await entry.publisher.publish(
          channel,
          "hint",
          payload,
          data.callId ? `call:${data.callId}` : undefined,
        );
        await countProviderUsage(db, nodeId, USAGE_DIMENSIONS.deliveryOperations);
      } catch (error) {
        await countProviderUsage(db, nodeId, USAGE_DIMENSIONS.publishFailures);
        throw error;
      }
    }),
  );
}

/** Bounded typing-event rate limiter (per conversation+user, 1 per 3 s). */
const typingWindow = new Map<string, number>();
export function allowTypingHint(
  userId: string,
  conversationId: string,
  now = Date.now(),
): boolean {
  const key = `${userId}:${conversationId}`;
  const last = typingWindow.get(key);
  if (last !== undefined && now - last < 3000) return false;
  if (typingWindow.size > 2000) {
    for (const [entry, at] of typingWindow) {
      if (now - at > 10_000) typingWindow.delete(entry);
    }
  }
  typingWindow.set(key, now);
  return true;
}

/**
 * Publishes a coalesced typing hint to serving providers of the other member
 * only, on that member's single personal channel. No channel is opened for an
 * offline member.
 */
export async function publishTypingHint(
  userId: string,
  conversationId: string,
): Promise<void> {
  return withDbFeature("typing", async () => {
    if (!allowTypingHint(userId, conversationId)) return;
    const entries = await activePublisherEntries();
    if (entries.length === 0) return;
    const db = getDb();
    const activeTotal = await countActiveRealtimeSessions(db);
    if (activeTotal === 0) return;
    const [match] = await db
      .select({ userA: matches.userA, userB: matches.userB })
      .from(matches)
      .where(eq(matches.id, conversationId))
      .limit(1);
    if (!match) return;
    const otherId = match.userA === userId ? match.userB : match.userA;
    const nodeIds = new Set(await providersForUser(db, otherId));
    const targets = entries.filter((entry) => nodeIds.has(entry.nodeId));
    if (targets.length === 0) return;
    const payload: RealtimeHintPayload = {
      v: 1,
      kind: "typing",
      conversationId,
      at: new Date().toISOString(),
    };
    const channel = userChannel(otherId);
    await Promise.allSettled(
      targets.map(async (entry) => {
        const nodeId = UUID_RE.test(entry.nodeId) ? entry.nodeId : null;
        await countProviderUsage(db, nodeId, USAGE_DIMENSIONS.publishOperations);
        try {
          await entry.publisher.publish(channel, "hint", payload);
          await countProviderUsage(db, nodeId, USAGE_DIMENSIONS.deliveryOperations);
        } catch (error) {
          await countProviderUsage(db, nodeId, USAGE_DIMENSIONS.publishFailures);
          throw error;
        }
      }),
    );
  });
}
