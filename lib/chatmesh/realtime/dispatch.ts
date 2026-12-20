import { desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { nodeTelemetry, outboxEvents, providerNodes } from "@/lib/db/schema";
import { claimOutboxBatch } from "@/lib/chatmesh/core/chat";
import { latestQuotaAssessments } from "@/lib/chatmesh/registry";
import { combineAdmission } from "@/lib/chatmesh/quota/engine";
import { logger } from "@/lib/observability/logger";
import { conversationChannel, userChannel } from "./channels";
import { envPublishers, publisherForNode, type HintPublisher } from "./adapters";
import type { RealtimeHintPayload } from "./client-types";

export type DispatchResult = {
  claimed: number;
  published: number;
  failed: number;
  adapters: number;
};

/**
 * Resolves publishers for outbox fan-out. Registry rows are authoritative:
 * only owner-approved, healthy/warning realtime nodes receive work. When the
 * registry table is empty (fresh deployment before seeding), env-configured
 * providers are used. A drained or retired node is never used.
 */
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

export async function activePublishers(): Promise<HintPublisher[]> {
  const db = getDb();
  const nodes = await db.select().from(providerNodes);
  if (nodes.length === 0) return envPublishers();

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
  const [quotaEntries, telemetryRows] = await Promise.all([
    Promise.all(
      candidates.map(async (node) => ({
        id: node.id,
        level: combineAdmission(await latestQuotaAssessments(db, node.id)),
      })),
    ),
    db
      .select({
        nodeId: nodeTelemetry.nodeId,
        capturedAt: nodeTelemetry.capturedAt,
        payload: nodeTelemetry.payload,
      })
      .from(nodeTelemetry)
      .where(inArray(nodeTelemetry.nodeId, candidateIds))
      .orderBy(desc(nodeTelemetry.capturedAt))
      .limit(Math.max(20, candidateIds.length * 4)),
  ]);
  const quotaLevel = new Map(quotaEntries.map((entry) => [entry.id, entry.level]));
  const telemetry = new Map<
    string,
    { capturedAt: Date; payload: Record<string, unknown> }
  >();
  for (const row of telemetryRows) {
    if (!telemetry.has(row.nodeId)) {
      telemetry.set(row.nodeId, { capturedAt: row.capturedAt, payload: row.payload });
    }
  }

  const cache = publisherCache();
  const publishers: HintPublisher[] = [];
  const seen = new Set<string>();
  for (const node of candidates) {
    const level = quotaLevel.get(node.id) ?? "stop";
    if (level === "decline" || level === "drain" || level === "stop") continue;
    const recent = telemetry.get(node.id);
    if (recent && Date.now() - new Date(recent.capturedAt).getTime() <= 5 * 60_000) {
      const nova = recent.payload.nova as Record<string, unknown> | undefined;
      if (nova?.deferOptionalJobs === true || nova?.reduceNewWorkloads === true) continue;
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
      if (publisher)
        cache.set(cacheKey, { publisher, expiresAt: Date.now() + 5 * 60_000 });
    }
    if (publisher && !seen.has(publisher.name)) {
      seen.add(publisher.name);
      publishers.push(publisher);
    }
  }
  return publishers;
}

function backoffMs(attempts: number): number {
  return Math.min(5 * 60_000, 1000 * 2 ** Math.min(8, Math.max(0, attempts - 1)));
}

/**
 * Drains pending outbox rows and publishes content-free hints to every active
 * realtime provider. At-least-once delivery is safe: hints only tell a client
 * to call /api/chatmesh/sync from its cursor, so duplicates are harmless.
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
    return { claimed: 0, published: 0, failed: 0, adapters: 0 };
  }

  let publishers: HintPublisher[];
  try {
    publishers = options.publishers ?? (await activePublishers());
  } catch (error) {
    logger.warn("outbox_publishers_unavailable", { error: String(error) });
    publishers = [];
  }

  const db = getDb();
  let published = 0;
  let failed = 0;
  // Publish all providers/channels for a row in parallel, and process a small
  // number of rows concurrently. Sequential fan-out across four providers and
  // two channels took ~8s per row, which exceeded the 60s lease for a batch of
  // 50. Bounded concurrency keeps a normal batch well inside the lease while
  // staying gentle on free-plan provider rate limits.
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
      const targets: string[] = [];
      if (conversationId) targets.push(conversationChannel(conversationId));
      if (recipientId) targets.push(userChannel(recipientId));

      const attempts: Promise<void>[] = [];
      for (const publisher of publishers) {
        for (const channel of targets) {
          attempts.push(
            publisher.publish(channel, "hint", hint).catch((error: unknown) => {
              throw new Error(`${publisher.name}: ${String(error).slice(0, 160)}`);
            }),
          );
        }
      }
      const settled = await Promise.allSettled(attempts);
      let ok = publishers.length > 0;
      let lastError: string | null = null;
      for (const result of settled) {
        if (result.status === "rejected") {
          ok = false;
          lastError =
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason);
        }
      }

      if (ok) {
        await db
          .update(outboxEvents)
          .set({
            status: "published",
            publishedAt: new Date(),
            leaseUntil: null,
            lastError: null,
            availableAt: sql`now()`,
          })
          .where(eq(outboxEvents.id, row.id));
        published += 1;
      } else {
        await db
          .update(outboxEvents)
          .set({
            status: "pending",
            leaseUntil: null,
            lastError: lastError ?? "no_realtime_provider",
            availableAt: new Date(Date.now() + backoffMs(row.attempts + 1)),
          })
          .where(eq(outboxEvents.id, row.id));
        failed += 1;
      }
    }
  });
  await Promise.all(workers);

  return { claimed: rows.length, published, failed, adapters: publishers.length };
}

/**
 * Immediate user-channel hint (e.g. incoming call). Best-effort; callers
 * should not await it on the request path or fail the request if it fails.
 */
export async function publishUserHint(
  userId: string,
  data: { kind: "call"; callId?: string },
): Promise<void> {
  const publishers = await activePublishers();
  if (publishers.length === 0) return;
  const payload: RealtimeHintPayload = {
    v: 1,
    kind: data.kind,
    at: new Date().toISOString(),
  };
  const channel = userChannel(userId);
  await Promise.allSettled(
    publishers.map((publisher) => publisher.publish(channel, "hint", payload)),
  );
}
