-- ChatMesh Phase 4C corrections:
-- B73 partition-scoped transfer staging
-- B74/B75/B82/B88 transaction-ordered replication, durable work, target checkpoints
-- B76/B77/B79 bounded writer authority and failover evidence
-- B86 durable global-security reconciliation and erasure tracking
-- P1 message routing index and replication policies.

-- ---------------------------------------------------------------------------
-- B73: partition-scoped staging table on every data node. A transfer stages
-- only rows that belong to one partition; import into real tables happens in
-- one target transaction restricted to that partition's scope.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "partition_transfer_staging" (
  "transfer_id" uuid NOT NULL,
  "partition_key" text NOT NULL,
  "table_name" text NOT NULL,
  "row_key" text NOT NULL,
  "row_data" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("transfer_id", "table_name", "row_key")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "partition_transfer_staging_partition_idx"
  ON "partition_transfer_staging" ("partition_key", "transfer_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- B75: target-side durable checkpoints and verified baseline records. These
-- live on the target database and advance in the same transaction as applied
-- changes, so a checkpoint can never claim work that was not committed.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "replication_target_checkpoints" (
  "partition_key" text NOT NULL,
  "source_node_id" uuid NOT NULL,
  "source_epoch" bigint NOT NULL,
  "last_change_id" bigint DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("partition_key", "source_node_id")
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "replication_baselines" (
  "partition_key" text NOT NULL,
  "source_node_id" uuid NOT NULL,
  "transfer_id" uuid NOT NULL,
  "baseline_epoch" bigint NOT NULL,
  "tables" integer NOT NULL,
  "rows" bigint NOT NULL,
  "checksum" text NOT NULL,
  "verified" boolean DEFAULT false NOT NULL,
  "verified_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("partition_key", "source_node_id")
);--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- B75: transaction identity for safe change visibility. A change row is only
-- eligible for replication once its transaction id is below the writer's
-- current snapshot xmin (finished transactions only). This prevents skipping
-- a change whose bigserial id was allocated before another transaction that
-- committed first.
-- ---------------------------------------------------------------------------
ALTER TABLE "replication_changes" ADD COLUMN IF NOT EXISTS "xact_id" xid8;--> statement-breakpoint

-- B74: durable replication work registered in the same writer transaction as
-- the row change. A partition with no changes has no row, so idle nodes are
-- not polled.
-- Append-only per committed transaction (partition_key, epoch, xact_id).
-- A single row per partition would serialize concurrent writer transactions
-- on the work-row lock and could block a later transaction from committing
-- before an earlier-id delayed transaction. Different transactions insert
-- different keys, so durable work registration never changes commit order.
CREATE TABLE IF NOT EXISTS "replication_work" (
  "partition_key" text NOT NULL,
  "epoch" bigint NOT NULL,
  "xact_id" xid8 NOT NULL,
  "first_change_id" bigint,
  "last_change_id" bigint,
  "pending_count" bigint DEFAULT 0 NOT NULL,
  "enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("partition_key", "epoch", "xact_id")
);--> statement-breakpoint

-- B76/B77/B79: bounded writer authority. The fence row stores the placement
-- fencing token; application writes must present a fresh control-plane
-- authority lease and reject after its expiry.
ALTER TABLE "writer_fences" ADD COLUMN IF NOT EXISTS "fencing_token" text;--> statement-breakpoint
ALTER TABLE "writer_fences" ADD COLUMN IF NOT EXISTS "authority_valid_until" timestamp with time zone;--> statement-breakpoint

CREATE OR REPLACE FUNCTION chatmesh_assert_writer_authority(
  p_partition text,
  p_epoch bigint,
  p_fencing_token text,
  p_authority_valid_until timestamp with time zone
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  current_epoch bigint;
  current_token text;
BEGIN
  SELECT active_epoch, fencing_token INTO current_epoch, current_token
    FROM writer_fences
   WHERE partition_key = p_partition
   FOR SHARE;
  IF current_epoch IS NULL THEN
    RAISE EXCEPTION 'chatmesh_unknown_partition' USING ERRCODE = 'P0001';
  END IF;
  IF current_epoch <> p_epoch THEN
    RAISE EXCEPTION 'chatmesh_stale_writer_epoch: partition=% supplied=% active=%', p_partition, p_epoch, current_epoch
      USING ERRCODE = 'P0001';
  END IF;
  IF p_fencing_token IS NOT NULL
     AND coalesce(current_token, '') <> p_fencing_token THEN
    RAISE EXCEPTION 'chatmesh_stale_writer_token: partition=%', p_partition
      USING ERRCODE = 'P0001';
  END IF;
  IF p_authority_valid_until IS NOT NULL AND now() > p_authority_valid_until THEN
    RAISE EXCEPTION 'chatmesh_writer_authority_expired: partition=% until=%', p_partition, p_authority_valid_until
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- B75: capture trigger writes transaction identity and durably registers
-- replication work in the same transaction as the row change.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION chatmesh_capture_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rec jsonb;
  row_key text;
  change_id bigint;
  part text;
  ep bigint;
BEGIN
  IF current_setting('chatmesh.replication_apply', true) = '1' THEN
    RETURN NULL;
  END IF;
  part := current_setting('chatmesh.partition_key', true);
  IF part IS NULL OR part = '' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN
    rec := to_jsonb(OLD);
  ELSE
    rec := to_jsonb(NEW);
  END IF;
  row_key := CASE TG_TABLE_NAME
    WHEN 'conversation_inbox' THEN coalesce(rec->>'match_id', '') || ':' || coalesce(rec->>'user_id', '')
    WHEN 'message_hides' THEN coalesce(rec->>'message_id', '') || ':' || coalesce(rec->>'user_id', '')
    WHEN 'mutes' THEN coalesce(rec->>'match_id', '') || ':' || coalesce(rec->>'user_id', '')
    WHEN 'blocks' THEN coalesce(rec->>'blocker', '') || ':' || coalesce(rec->>'blocked', '')
    WHEN 'conversation_streams' THEN coalesce(rec->>'conversation_id', '')
    WHEN 'message_events' THEN coalesce(rec->>'event_id', '')
    ELSE coalesce(rec->>'id', '')
  END;
  ep := coalesce(nullif(current_setting('chatmesh.writer_epoch', true), '')::bigint, 1);
  INSERT INTO replication_changes
    (partition_key, epoch, xact_id, table_name, op, row_key, row_data, old_data)
  VALUES (
    part, ep, pg_current_xact_id(), TG_TABLE_NAME, substr(TG_OP, 1, 1), row_key,
    CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE rec END,
    CASE WHEN TG_OP = 'DELETE' THEN rec ELSE NULL END
  )
  RETURNING id INTO change_id;

  INSERT INTO replication_work
    (partition_key, epoch, xact_id, first_change_id, last_change_id, pending_count, enqueued_at, updated_at)
  VALUES (part, ep, pg_current_xact_id(), change_id, change_id, 1, now(), now())
  ON CONFLICT (partition_key, epoch, xact_id) DO UPDATE SET
    first_change_id = coalesce(replication_work.first_change_id, EXCLUDED.first_change_id),
    last_change_id = greatest(replication_work.last_change_id, EXCLUDED.last_change_id),
    pending_count = replication_work.pending_count + 1,
    updated_at = now();
  RETURN NULL;
END;
$$;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Control-plane tables: replication policies/backoff, reconciliation jobs,
-- account erasure tracking, message routing index and placement authority.
-- ---------------------------------------------------------------------------
ALTER TABLE "database_placements" ADD COLUMN IF NOT EXISTS "authority_valid_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "database_placements" ADD COLUMN IF NOT EXISTS "authority_holder" text;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "replication_target_policies" (
  "node_id" uuid PRIMARY KEY NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "required" boolean DEFAULT true NOT NULL,
  "mode" text DEFAULT 'standby' NOT NULL,
  "max_lag_ms" integer DEFAULT 300000 NOT NULL,
  "priority" integer DEFAULT 100 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "replication_target_policies_mode_check" CHECK ("mode" in ('standby','offsite-backup','nova-recovery','none'))
);--> statement-breakpoint
ALTER TABLE "replication_target_policies"
  ADD CONSTRAINT "replication_target_policies_node_id_provider_nodes_id_fk"
  FOREIGN KEY ("node_id") REFERENCES "public"."provider_nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "replication_schedule" (
  "partition_key" text NOT NULL,
  "target_node_id" uuid NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "state" text DEFAULT 'idle' NOT NULL,
  "last_error" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("partition_key", "target_node_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "replication_schedule_due_idx"
  ON "replication_schedule" ("state", "next_attempt_at");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "partition_reconciliation_jobs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "kind" text NOT NULL,
  "user_id" text,
  "partner_id" text,
  "subject_id" text,
  "partition_key" text,
  "target_node_id" uuid,
  "payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "partition_reconciliation_jobs_due_idx"
  ON "partition_reconciliation_jobs" ("status", "next_attempt_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "partition_reconciliation_jobs_user_idx"
  ON "partition_reconciliation_jobs" ("user_id", "status");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "account_erasure_requests" (
  "user_id" text PRIMARY KEY NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "scope" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "requested_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone,
  "last_error" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "account_erasure_requests_status_check" CHECK ("status" in ('pending','in_progress','complete'))
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "message_routes" (
  "message_id" uuid PRIMARY KEY NOT NULL,
  "match_id" uuid NOT NULL,
  "partition_key" text NOT NULL,
  "writer_node_id" uuid,
  "ownership_epoch" bigint DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "message_routes_match_idx" ON "message_routes" ("match_id");--> statement-breakpoint
