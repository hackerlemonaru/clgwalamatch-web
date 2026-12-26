-- ChatMesh Phase 4b: destination claims, signed realtime allocation binding,
-- writer-fence locking, transfer protocol state, cross-partition projection,
-- control-plane operations and DB activity instrumentation.
-- Additive and expand-only. Safe after 0016.

-- ---------------------------------------------------------------------------
-- Outbox destination-level claims (B50).
-- ---------------------------------------------------------------------------
ALTER TABLE "outbox_deliveries" ADD COLUMN "claimed_by" uuid;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD COLUMN "claimed_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
CREATE INDEX "outbox_deliveries_claim_idx" ON "outbox_deliveries" USING btree ("outbox_id","status","claimed_until");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Realtime sessions: server allocation id, confirmation, attach monitoring.
-- ---------------------------------------------------------------------------
ALTER TABLE "realtime_sessions" ADD COLUMN "allocation_id" text;--> statement-breakpoint
ALTER TABLE "realtime_sessions" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "realtime_sessions" ADD COLUMN "attach_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "realtime_sessions" ADD COLUMN "last_renewed_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "realtime_sessions_allocation_unique" ON "realtime_sessions" USING btree ("allocation_id") WHERE "allocation_id" IS NOT NULL;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Reservations: release marker and correlation ref (B47).
-- ---------------------------------------------------------------------------
ALTER TABLE "budget_reservations" ADD COLUMN "ref" text;--> statement-breakpoint
ALTER TABLE "budget_reservations" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "budget_reservations_active_idx" ON "budget_reservations" USING btree ("node_id","dimension","expires_at") WHERE "released_at" IS NULL;--> statement-breakpoint
CREATE INDEX "budget_reservations_ref_idx" ON "budget_reservations" USING btree ("ref");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Writer fence: serialize in-flight transactions with epoch changes (B56).
-- The FOR SHARE row lock makes an ownership transfer wait for any transaction
-- that already asserted its authority, and makes a transaction that starts
-- after the transfer fail the assertion. A transaction therefore cannot
-- commit conflicting data after ownership transfer.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION chatmesh_assert_writer_epoch(p_partition text, p_epoch bigint)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  current_epoch bigint;
BEGIN
  SELECT active_epoch INTO current_epoch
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
END;
$$;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Durable ownership-transfer state (Task 4 / B57).
-- ---------------------------------------------------------------------------
CREATE TABLE "partition_transfers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "partition_key" text NOT NULL,
  "from_node_id" text NOT NULL,
  "to_node_id" text NOT NULL,
  "from_epoch" bigint NOT NULL,
  "to_epoch" bigint NOT NULL,
  "state" text DEFAULT 'preparing' NOT NULL,
  "failed_step" text,
  "details" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "started_at" timestamp with time zone DEFAULT now() NOT NULL,
  "cutover_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "last_error" text,
  CONSTRAINT "partition_transfers_state_check" CHECK ("state" IN ('preparing','fenced','syncing','verified','promoted','completed','rollback','failed'))
);--> statement-breakpoint
CREATE INDEX "partition_transfers_partition_idx" ON "partition_transfers" USING btree ("partition_key","started_at" desc);--> statement-breakpoint

-- Derived, non-authoritative cross-partition inbox projection.
CREATE TABLE "inbox_projections" (
  "user_id" text NOT NULL,
  "match_id" uuid NOT NULL,
  "partition_key" text NOT NULL,
  "payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "last_activity_at" timestamp with time zone NOT NULL,
  "rebuilt_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("user_id","match_id")
);--> statement-breakpoint
CREATE INDEX "inbox_projections_user_activity_idx" ON "inbox_projections" USING btree ("user_id","last_activity_at" desc);--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Control-plane operation log: idempotent, signed, epoch-fenced operations.
-- ---------------------------------------------------------------------------
CREATE TABLE "control_plane_operations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "idempotency_key" text NOT NULL,
  "controller_id" text NOT NULL,
  "epoch" bigint NOT NULL,
  "op_type" text NOT NULL,
  "payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" text DEFAULT 'applied' NOT NULL,
  "result" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "applied_at" timestamp with time zone
);--> statement-breakpoint
CREATE UNIQUE INDEX "control_plane_operations_key_unique" ON "control_plane_operations" USING btree ("idempotency_key");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- DB activity samples: feature-tagged wake-up instrumentation (Task 5).
-- ---------------------------------------------------------------------------
CREATE TABLE "db_activity_samples" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "instance_id" text NOT NULL,
  "feature" text NOT NULL,
  "queries" integer DEFAULT 1 NOT NULL,
  "captured_at" timestamp with time zone DEFAULT now() NOT NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL
);--> statement-breakpoint
CREATE INDEX "db_activity_samples_time_idx" ON "db_activity_samples" USING btree ("captured_at" desc);--> statement-breakpoint
