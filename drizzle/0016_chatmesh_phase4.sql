-- ChatMesh Phase 4: distributed ownership, session-aware routing, quota
-- unknowns, per-destination delivery tracking, telemetry sequencing.
-- Additive and expand-only. Safe for production ordering after 0015.

-- ---------------------------------------------------------------------------
-- Quota samples: unknown usage must never be stored or read as zero.
-- ---------------------------------------------------------------------------
ALTER TABLE "provider_quota_samples" ALTER COLUMN "used_value" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_quota_samples" ADD COLUMN "unknown" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_quota_samples" ADD COLUMN "confidence" double precision;--> statement-breakpoint
ALTER TABLE "provider_quota_samples" ADD COLUMN "metric_kind" text DEFAULT 'cumulative' NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_quota_samples" ADD COLUMN "notes" text;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Provider registry: verification evidence and replacement lineage.
-- ---------------------------------------------------------------------------
ALTER TABLE "provider_nodes" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provider_nodes" ADD COLUMN "verified_by" text;--> statement-breakpoint
ALTER TABLE "provider_nodes" ADD COLUMN "replaces_node_id" uuid;--> statement-breakpoint
ALTER TABLE "provider_nodes" ADD COLUMN "quarantine_reason" text;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Outbox: lease ownership token, hint dedupe key, coalescing counter.
-- ---------------------------------------------------------------------------
ALTER TABLE "outbox_events" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "dedupe_key" text;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "coalesced_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "outbox_events_lease_token_idx" ON "outbox_events" USING btree ("lease_token");--> statement-breakpoint
CREATE INDEX "outbox_events_dedupe_idx" ON "outbox_events" USING btree ("dedupe_key") WHERE "status" = 'pending';--> statement-breakpoint

CREATE TABLE "outbox_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"outbox_id" uuid NOT NULL,
	"target" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"delivered_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_deliveries_status_check" CHECK ("outbox_deliveries"."status" in ('pending','delivered','failed'))
);--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_outbox_id_outbox_events_id_fk" FOREIGN KEY ("outbox_id") REFERENCES "public"."outbox_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_deliveries_outbox_target_unique" ON "outbox_deliveries" USING btree ("outbox_id","target");--> statement-breakpoint
CREATE INDEX "outbox_deliveries_outbox_status_idx" ON "outbox_deliveries" USING btree ("outbox_id","status");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Realtime session leases: which provider serves which live connection.
-- ---------------------------------------------------------------------------
CREATE TABLE "realtime_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text,
	"provider_node_id" uuid,
	"provider_kind" text NOT NULL,
	"connection_id" text NOT NULL,
	"channels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	CONSTRAINT "realtime_sessions_state_check" CHECK ("realtime_sessions"."state" in ('active','closed','revoked','expired'))
);--> statement-breakpoint
ALTER TABLE "realtime_sessions" ADD CONSTRAINT "realtime_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "realtime_sessions" ADD CONSTRAINT "realtime_sessions_provider_node_id_provider_nodes_id_fk" FOREIGN KEY ("provider_node_id") REFERENCES "public"."provider_nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "realtime_sessions_connection_unique" ON "realtime_sessions" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "realtime_sessions_user_state_idx" ON "realtime_sessions" USING btree ("user_id","state");--> statement-breakpoint
CREATE INDEX "realtime_sessions_provider_state_idx" ON "realtime_sessions" USING btree ("provider_node_id","state");--> statement-breakpoint
CREATE INDEX "realtime_sessions_expiry_idx" ON "realtime_sessions" USING btree ("expires_at");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Control-plane cached routing snapshots and leader leases.
-- ---------------------------------------------------------------------------
CREATE TABLE "routing_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" bigint NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"signature" text,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "routing_snapshots_version_unique" ON "routing_snapshots" USING btree ("version");--> statement-breakpoint
CREATE INDEX "routing_snapshots_expiry_idx" ON "routing_snapshots" USING btree ("expires_at" desc);--> statement-breakpoint

CREATE TABLE "control_plane_leases" (
	"lease_key" text PRIMARY KEY NOT NULL,
	"holder_id" text NOT NULL,
	"epoch" bigint DEFAULT 1 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- DatabaseMesh fencing: one authoritative writer epoch per partition.
-- ---------------------------------------------------------------------------
CREATE TABLE "writer_fences" (
	"partition_key" text PRIMARY KEY NOT NULL,
	"active_epoch" bigint DEFAULT 1 NOT NULL,
	"previous_epoch" bigint,
	"fenced_at" timestamp with time zone,
	"fenced_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
INSERT INTO "writer_fences" ("partition_key", "active_epoch") VALUES ('default', 1) ON CONFLICT ("partition_key") DO NOTHING;--> statement-breakpoint

CREATE OR REPLACE FUNCTION chatmesh_assert_writer_epoch(p_partition text, p_epoch bigint)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  current_epoch bigint;
BEGIN
  SELECT active_epoch INTO current_epoch FROM writer_fences WHERE partition_key = p_partition;
  IF current_epoch IS NULL THEN
    RAISE EXCEPTION 'chatmesh_unknown_partition' USING ERRCODE = 'P0001';
  END IF;
  IF current_epoch <> p_epoch THEN
    RAISE EXCEPTION 'chatmesh_stale_writer_epoch: partition=% supplied=% active=%', p_partition, p_epoch, current_epoch
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION chatmesh_claim_writer_epoch(p_partition text, p_new_epoch bigint, p_actor text)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  old_epoch bigint;
BEGIN
  IF p_new_epoch IS NULL OR p_new_epoch <= 0 THEN
    RAISE EXCEPTION 'chatmesh_invalid_epoch' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO writer_fences (partition_key, active_epoch, fenced_at, fenced_by, updated_at)
  VALUES (p_partition, p_new_epoch, now(), p_actor, now())
  ON CONFLICT (partition_key) DO NOTHING;
  IF FOUND THEN
    RETURN 0;
  END IF;
  UPDATE writer_fences
    SET previous_epoch = active_epoch,
        active_epoch = p_new_epoch,
        fenced_at = now(),
        fenced_by = p_actor,
        updated_at = now()
  WHERE partition_key = p_partition AND active_epoch < p_new_epoch
  RETURNING previous_epoch INTO old_epoch;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'chatmesh_epoch_not_advanced: partition=% requested=%', p_partition, p_new_epoch
      USING ERRCODE = 'P0001';
  END IF;
  RETURN old_epoch;
END;
$$;--> statement-breakpoint

ALTER TABLE "database_placements" ADD COLUMN "ownership_epoch" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "database_placements" ADD COLUMN "fencing_token" text;--> statement-breakpoint
ALTER TABLE "database_placements" ADD COLUMN "last_validated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "database_placements" ADD COLUMN "failover_eligible" boolean DEFAULT false NOT NULL;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Telemetry sequence: rejects replayed/out-of-order samples per node.
-- ---------------------------------------------------------------------------
ALTER TABLE "node_telemetry" ADD COLUMN "sequence" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "node_telemetry_node_sequence_unique" ON "node_telemetry" USING btree ("node_id","sequence") WHERE "sequence" IS NOT NULL;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Backup verification evidence (real incremental/PITR capability tracking).
-- ---------------------------------------------------------------------------
ALTER TABLE "backup_runs" ADD COLUMN "verification" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "backup_runs" ADD COLUMN "recoverable" boolean DEFAULT false NOT NULL;--> statement-breakpoint
