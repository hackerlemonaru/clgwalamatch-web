CREATE TABLE "database_placements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"partition_key" text DEFAULT 'default' NOT NULL,
	"canonical_node_id" uuid,
	"writer_node_id" uuid,
	"migration_target_node_id" uuid,
	"route_epoch" integer DEFAULT 1 NOT NULL,
	"replication_state" text DEFAULT 'unknown' NOT NULL,
	"migration_state" text DEFAULT 'steady' NOT NULL,
	"last_checkpoint_at" timestamp with time zone,
	"fenced_at" timestamp with time zone,
	"notes" text,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "database_placements_replication_check" CHECK ("database_placements"."replication_state" in ('unknown','pending','streaming','caught_up','verified','failed')),
	CONSTRAINT "database_placements_migration_check" CHECK ("database_placements"."migration_state" in ('steady','planning','copying','syncing','verifying','fencing','cutover','rollback'))
);
--> statement-breakpoint
CREATE TABLE "node_telemetry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text DEFAULT 'healthy' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "database_placements" ADD CONSTRAINT "database_placements_canonical_node_id_provider_nodes_id_fk" FOREIGN KEY ("canonical_node_id") REFERENCES "public"."provider_nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_placements" ADD CONSTRAINT "database_placements_writer_node_id_provider_nodes_id_fk" FOREIGN KEY ("writer_node_id") REFERENCES "public"."provider_nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_placements" ADD CONSTRAINT "database_placements_migration_target_node_id_provider_nodes_id_fk" FOREIGN KEY ("migration_target_node_id") REFERENCES "public"."provider_nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_telemetry" ADD CONSTRAINT "node_telemetry_node_id_provider_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."provider_nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "database_placements_partition_unique" ON "database_placements" USING btree ("partition_key");--> statement-breakpoint
CREATE INDEX "database_placements_writer_idx" ON "database_placements" USING btree ("writer_node_id");--> statement-breakpoint
CREATE INDEX "node_telemetry_node_captured_idx" ON "node_telemetry" USING btree ("node_id","captured_at" desc);--> statement-breakpoint
CREATE INDEX "node_telemetry_captured_idx" ON "node_telemetry" USING btree ("captured_at" desc);