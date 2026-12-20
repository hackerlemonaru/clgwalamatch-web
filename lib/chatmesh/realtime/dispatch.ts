import { eq, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { outboxEvents, providerNodes } from "@/lib/db/schema";
import { claimOutboxBatch } from "@/lib/chatmesh/core/chat";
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
export async function activePublishers(): Promise<HintPublisher[]> {
  const db = getDb();
  const nodes = await db.select().from(providerNodes);
  if (nodes.length === 0) return envPublishers();

  const eligible = nodes
    .filter(
      (node) =>
        node.roles.includes("realtime") &&
        node.ownerApproved &&
        (node.state === "healthy" || node.state === "warning"),
    )
    .sort((a, b) => b.priority - a.priority);

  const publishers: HintPublisher[] = [];
  const seen = new Set<string>();
  for (const node of eligible) {
    const publisher = publisherForNode({
      kind: node.kind,
      name: node.name,
      secretRef: node.secretRef,
      endpoint: node.endpoint,
      config: node.config,
    });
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

  for (const row of rows) {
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

    let ok = publishers.length > 0;
    let lastError: string | null = null;
    for (const publisher of publishers) {
      for (const channel of targets) {
        try {
          await publisher.publish(channel, "hint", hint);
        } catch (error) {
          ok = false;
          lastError = `${publisher.name}: ${String(error).slice(0, 160)}`;
        }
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
