import { sql, type SQL } from "drizzle-orm";

/**
 * Durable monthly provider usage accounting.
 *
 * Counters live in Postgres (never in disposable outbox rows), keyed by
 * provider node, dimension and the first instant of the UTC month. Every real
 * publish, delivery, retry, failure and connection allocation increments a
 * counter at the operation site so month-to-date usage survives seven-day
 * hint retention, session expiry and process restarts.
 */
export type UsageExecutor = {
  execute: (query: SQL) => PromiseLike<unknown>;
};

export const USAGE_DIMENSIONS = {
  publishOperations: "realtime_publish_operations_month",
  deliveryOperations: "realtime_delivery_operations_month",
  publishFailures: "realtime_publish_failures_month",
  publishRetries: "realtime_publish_retries_month",
  providerRejections: "realtime_provider_rejections_month",
  connectionAllocations: "connection_allocations_month",
} as const;

export type UsageDimension = (typeof USAGE_DIMENSIONS)[keyof typeof USAGE_DIMENSIONS];

/** First instant of the UTC calendar month containing `now`. */
export function usagePeriodStart(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export async function incrementUsageCounter(
  db: UsageExecutor,
  input: {
    nodeId: string;
    dimension: UsageDimension | string;
    amount?: number;
    periodStart?: Date;
  },
): Promise<void> {
  const amount = input.amount ?? 1;
  if (!(amount > 0) || !Number.isFinite(amount)) return;
  // Always key to the UTC month boundary, even when the caller passes the
  // operation timestamp (for example a realtime allocation time).
  const periodStart = usagePeriodStart(input.periodStart ?? new Date());
  await db.execute(sql`
    insert into provider_usage_counters (node_id, dimension, period_start, value, updated_at)
    values (${input.nodeId}::uuid, ${input.dimension}, ${periodStart.toISOString()}::timestamptz, ${amount}, now())
    on conflict (node_id, dimension, period_start)
    do update set value = provider_usage_counters.value + excluded.value, updated_at = now()
  `);
}

export async function recordMonthlyActiveUser(
  db: UsageExecutor,
  input: { nodeId: string; userId: string; periodStart?: Date },
): Promise<void> {
  if (!input.nodeId || !input.userId) return;
  const periodStart = usagePeriodStart(input.periodStart ?? new Date());
  await db.execute(sql`
    insert into provider_usage_monthly_users (node_id, period_start, user_id, first_seen_at)
    values (${input.nodeId}::uuid, ${periodStart.toISOString()}::timestamptz, ${input.userId}, now())
    on conflict (node_id, period_start, user_id) do nothing
  `);
}

export type DurableMonthlyUsage = {
  periodStart: string;
  publishOperations: number;
  deliveryOperations: number;
  publishFailures: number;
  publishRetries: number;
  providerRejections: number;
  connectionAllocations: number;
  mauMonth: number;
};

function firstRow(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) return (value[0] ?? {}) as Record<string, unknown>;
  return ((value as { rows?: unknown[] } | null)?.rows?.[0] ?? {}) as Record<
    string,
    unknown
  >;
}

/** Reads durable month-to-date usage for one provider node. */
export async function readDurableMonthlyUsage(
  db: UsageExecutor,
  nodeId: string,
  now: Date = new Date(),
): Promise<DurableMonthlyUsage> {
  const periodStart = usagePeriodStart(now);
  const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const iso = periodStart.toISOString();
  const endIso = periodEnd.toISOString();
  // Range + distinct aggregation also repairs rows written with a mid-month
  // timestamp before period normalization, without a destructive migration.
  const counters = firstRow(
    await db.execute(sql`
      select
        coalesce(sum(value) filter (where dimension = 'realtime_publish_operations_month'), 0) as publish_ops,
        coalesce(sum(value) filter (where dimension = 'realtime_delivery_operations_month'), 0) as delivery_ops,
        coalesce(sum(value) filter (where dimension = 'realtime_publish_failures_month'), 0) as publish_failures,
        coalesce(sum(value) filter (where dimension = 'realtime_publish_retries_month'), 0) as publish_retries,
        coalesce(sum(value) filter (where dimension = 'realtime_provider_rejections_month'), 0) as provider_rejections,
        coalesce(sum(value) filter (where dimension = 'connection_allocations_month'), 0) as connection_allocations
      from provider_usage_counters
      where node_id = ${nodeId}::uuid
        and period_start >= ${iso}::timestamptz
        and period_start < ${endIso}::timestamptz
    `),
  );
  const users = firstRow(
    await db.execute(sql`
      select count(distinct user_id)::int as mau from provider_usage_monthly_users
      where node_id = ${nodeId}::uuid
        and period_start >= ${iso}::timestamptz
        and period_start < ${endIso}::timestamptz
    `),
  );
  return {
    periodStart: iso,
    publishOperations: Number(counters.publish_ops ?? 0),
    deliveryOperations: Number(counters.delivery_ops ?? 0),
    publishFailures: Number(counters.publish_failures ?? 0),
    publishRetries: Number(counters.publish_retries ?? 0),
    providerRejections: Number(counters.provider_rejections ?? 0),
    connectionAllocations: Number(counters.connection_allocations ?? 0),
    mauMonth: Number(users.mau ?? 0),
  };
}
