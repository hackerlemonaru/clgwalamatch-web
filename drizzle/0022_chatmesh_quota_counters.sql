-- Durable monthly provider usage counters and distinct MAU tracking.
-- Free provider plans may not expose usage APIs, and realtime outbox hints
-- expire after seven days, so admission uses durable month-to-date counters
-- accumulated at the operation that actually consumes provider quota.
CREATE TABLE IF NOT EXISTS "provider_usage_counters" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "node_id" uuid NOT NULL REFERENCES "provider_nodes"("id") ON DELETE CASCADE,
  "dimension" text NOT NULL,
  "period_start" timestamp with time zone NOT NULL,
  "value" double precision DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_usage_counters_node_dimension_period_unique"
ON "provider_usage_counters" USING btree ("node_id","dimension","period_start");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "provider_usage_monthly_users" (
  "node_id" uuid NOT NULL REFERENCES "provider_nodes"("id") ON DELETE CASCADE,
  "period_start" timestamp with time zone NOT NULL,
  "user_id" text NOT NULL,
  "first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "provider_usage_monthly_users_node_id_period_start_user_id_pk"
    PRIMARY KEY ("node_id","period_start","user_id")
);
