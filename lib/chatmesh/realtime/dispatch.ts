import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { outboxDeliveries, outboxEvents, providerNodes } from "@/lib/db/schema";
import { claimOutboxBatch } from "@/lib/chatmesh/core/chat";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";
import {
  admissionRank,
  combineAdmission,
  prefersOtherProvider,
  worstUsageRatio,
} from "@/lib/chatmesh/quota/engine";
import { logger } from "@/lib/observability/logger";
import { conversationChannel, userChannel } from "./channels";
import { envPublishers, publisherForNode, type HintPublisher } from "./adapters";
import type { RealtimeHintPayload } from "./client-types";
import {
  countActiveRealtimeSessions,
  providersForChannel,
  providersForUser,
} from "./session";

export type DispatchResult = {
  claimed: number;
  published: number;
  failed: number;
  adapters: number;
  skippedDestinations: number;
  deliveries: number;
};

type PublisherCacheEntry = { publisher: HintPublisher; expiresAt: number };
const globalForPublishers = globalThis as unknown as {
  __cwmPublisherCache?: Map<string, PublisherCacheEntry>;
  __cwmPublisherNodes?: Map<string, { nodeId: string; publisher: HintPublisher }>;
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
  if (nodes.length === 0) {
    return envPublishers().map((publisher, index) => ({
      nodeId: `env:${publisher.name}`,
      name: publisher.name,
      priority: 100 - index,
      admissionRank: 0,
      worstUsage: 0,
      publisher,
    }));
  }

  const candidates = nodes
    .filter(
      (node) =>
        node.roles.includes("realtime") &&
        node.ownerApproved &&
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
 * Session-aware target resolution.
 *
 * - When the caller injects publishers (tests/simulator), every injected
 *   publisher gets the conversation + recipient channels.
 * - In normal operation the realtime_sessions leases are authoritative: a user
 *   channel is published only through providers currently serving that user's
 *   session; a conversation channel only through providers serving a live
 *   session subscribed to it. If there are no live sessions at all (fresh
 *   deployment or clients that have not registered yet), one best eligible
 *   provider is used as a compatibility fallback.
 */
async function resolveTargets(input: {
  conversationId: string | null;
  recipientId: string | null;
  entries: ActivePublisher[];
  injected: boolean;
}): Promise<{ publisher: HintPublisher; channel: string }[]> {
  const channels: string[] = [];
  if (input.conversationId) channels.push(conversationChannel(input.conversationId));
  if (input.recipientId) channels.push(userChannel(input.recipientId));
  if (channels.length === 0 || input.entries.length === 0) return [];

  if (input.injected) {
    const out: { publisher: HintPublisher; channel: string }[] = [];
    for (const entry of input.entries) {
      for (const channel of channels) out.push({ publisher: entry.publisher, channel });
    }
    return out;
  }

  const db = getDb();
  const activeTotal = await countActiveRealtimeSessions(db);
  if (activeTotal === 0) {
    const best = input.entries[0]!;
    return channels.map((channel) => ({ publisher: best.publisher, channel }));
  }

  const allowedNodes = new Map(input.entries.map((entry) => [entry.nodeId, entry]));
  const targets: { publisher: HintPublisher; channel: string }[] = [];
  const seen = new Set<string>();
  const addChannel = async (channel: string, nodeIds: string[]) => {
    for (const nodeId of nodeIds) {
      const entry = allowedNodes.get(nodeId);
      if (!entry) continue;
      const key = `${entry.publisher.name}|${channel}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ publisher: entry.publisher, channel });
    }
  };
  if (input.recipientId) {
    await addChannel(
      userChannel(input.recipientId),
      await providersForUser(db, input.recipientId),
    );
  }
  if (input.conversationId) {
    const channel = conversationChannel(input.conversationId);
    await addChannel(channel, await providersForChannel(db, channel));
  }
  return targets;
}

/**
 * Drains pending outbox rows with per-destination delivery tracking.
 *
 * - Lease ownership is enforced on every update: an expired/stale worker that
 *   lost its lease can never mark a row published or overwrite its state.
 * - Each (publisher, channel) destination is tracked in outbox_deliveries. A
 *   partial failure retries only failed destinations; already-delivered
 *   providers never receive the same publication again.
 * - Session-aware routing avoids fan-out to providers with no serving session.
 */
export async function dispatchOutbox(
  options: {
    limit?: number;
    publishers?: HintPublisher[];
  } = {},
): Promise<DispatchResult> {
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const rows = await claimOutboxBatch(limit);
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

  let entries: ActivePublisher[];
  const injected = Boolean(options.publishers);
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
  }

  const db = getDb();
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

      const hint: RealtimeHintPayload = {
        v: 1,
        kind: "sync",
        conversationId: conversationId ?? undefined,
        seq,
        at: new Date().toISOString(),
      };
      const targets = await resolveTargets({
        conversationId,
        recipientId,
        entries,
        injected,
      });
      if (targets.length === 0) {
        skippedDestinations += 1;
      }

      // Ensure a delivery row exists per target and load current status.
      if (targets.length > 0) {
        await db
          .insert(outboxDeliveries)
          .values(
            targets.map((target) => ({
              outboxId: row.id,
              target: `${target.publisher.name}|${target.channel}`,
            })),
          )
          .onConflictDoNothing();
      }
      const existing = targets.length
        ? await db
            .select()
            .from(outboxDeliveries)
            .where(eq(outboxDeliveries.outboxId, row.id))
        : [];
      const deliveredKeys = new Set(
        existing.filter((item) => item.status === "delivered").map((item) => item.target),
      );
      const pendingTargets = targets.filter(
        (target) => !deliveredKeys.has(`${target.publisher.name}|${target.channel}`),
      );

      const failures: string[] = [];
      await Promise.all(
        pendingTargets.map(async (target) => {
          const targetKey = `${target.publisher.name}|${target.channel}`;
          try {
            await target.publisher.publish(target.channel, "hint", hint);
            deliveries += 1;
            await db
              .update(outboxDeliveries)
              .set({
                status: "delivered",
                deliveredAt: new Date(),
                attempts: sql`${outboxDeliveries.attempts} + 1`,
                lastError: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(outboxDeliveries.outboxId, row.id),
                  eq(outboxDeliveries.target, targetKey),
                ),
              );
          } catch (error) {
            const message = String(error).slice(0, 180);
            failures.push(`${targetKey}: ${message}`);
            await db
              .update(outboxDeliveries)
              .set({
                status: "failed",
                attempts: sql`${outboxDeliveries.attempts} + 1`,
                lastError: message,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(outboxDeliveries.outboxId, row.id),
                  eq(outboxDeliveries.target, targetKey),
                ),
              );
          }
        }),
      );

      // Every required target is either already delivered or just succeeded.
      const ok = failures.length === 0;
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
        const updated = await db
          .update(outboxEvents)
          .set({
            status: "pending",
            leaseUntil: null,
            leaseToken: null,
            lastError: failures.join("; ").slice(0, 500),
            availableAt: new Date(Date.now() + backoffMs(row.attempts + 1)),
          })
          .where(and(leaseWhere, eq(outboxEvents.status, "leased")))
          .returning({ id: outboxEvents.id });
        // A stale worker that lost its lease does not count as a failed row
        // owned by this worker.
        if (updated.length > 0) failed += 1;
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

/**
 * Immediate user-channel hint (e.g. incoming call). Session-aware: published
 * only through providers currently serving that user, never to every account.
 */
export async function publishUserHint(
  userId: string,
  data: { kind: "call"; callId?: string },
): Promise<void> {
  const entries = await activePublisherEntries();
  if (entries.length === 0) return;
  const db = getDb();
  let targets: ActivePublisher[] = [];
  const activeTotal = await countActiveRealtimeSessions(db);
  if (activeTotal === 0) {
    targets = [entries[0]!];
  } else {
    const nodeIds = new Set(await providersForUser(db, userId));
    targets = entries.filter((entry) => nodeIds.has(entry.nodeId));
  }
  if (targets.length === 0) return;
  const payload: RealtimeHintPayload = {
    v: 1,
    kind: data.kind,
    at: new Date().toISOString(),
  };
  const channel = userChannel(userId);
  await Promise.allSettled(
    targets.map((entry) => entry.publisher.publish(channel, "hint", payload)),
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

/** Publishes a coalesced typing hint to serving providers only. */
export async function publishTypingHint(
  userId: string,
  conversationId: string,
): Promise<void> {
  if (!allowTypingHint(userId, conversationId)) return;
  const channel = conversationChannel(conversationId);
  const entries = await activePublisherEntries();
  if (entries.length === 0) return;
  const db = getDb();
  const nodeIds = new Set(await providersForChannel(db, channel));
  const targets = entries.filter((entry) => nodeIds.has(entry.nodeId));
  const payload: RealtimeHintPayload = {
    v: 1,
    kind: "sync",
    conversationId,
    at: new Date().toISOString(),
  };
  await Promise.allSettled(
    targets.map((entry) => entry.publisher.publish(channel, "hint", payload)),
  );
}
