CREATE TABLE "attachment_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"object_key" text NOT NULL,
	"kind" text NOT NULL,
	"expected_mime" text NOT NULL,
	"expected_size" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"message_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "budget_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"dimension" text NOT NULL,
	"amount" double precision NOT NULL,
	"workload" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversation_inbox" (
	"match_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_message_at" timestamp with time zone,
	"last_message_id" uuid,
	"last_preview" text,
	"last_from_me" boolean DEFAULT false NOT NULL,
	"last_kind" text,
	"unread_count" integer DEFAULT 0 NOT NULL,
	"last_read_sequence" bigint DEFAULT 0 NOT NULL,
	"last_delivered_sequence" bigint DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_inbox_match_id_user_id_pk" PRIMARY KEY("match_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "conversation_streams" (
	"conversation_id" uuid PRIMARY KEY NOT NULL,
	"last_sequence" bigint DEFAULT 0 NOT NULL,
	"min_replay_sequence" bigint DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deletion_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_type" text DEFAULT 'object' NOT NULL,
	"subject_id" text,
	"object_key" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "message_events" (
	"event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"sequence" bigint NOT NULL,
	"type" text NOT NULL,
	"entity_id" uuid,
	"actor_id" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid,
	"topic" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "provider_nodes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"roles" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"state" text DEFAULT 'new' NOT NULL,
	"owner_approved" boolean DEFAULT false NOT NULL,
	"secret_ref" text,
	"quota_scope" text NOT NULL,
	"endpoint" text,
	"region" text,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"last_healthy_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_nodes_state_check" CHECK ("provider_nodes"."state" in ('new','verifying','healthy','warning','draining','read_only','quarantined','retired'))
);
--> statement-breakpoint
CREATE TABLE "provider_quota_samples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"dimension" text NOT NULL,
	"limit_value" double precision NOT NULL,
	"used_value" double precision NOT NULL,
	"reserved_value" double precision DEFAULT 0 NOT NULL,
	"source" text DEFAULT 'estimate' NOT NULL,
	"measured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resets_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD COLUMN "scope_id" text;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD COLUMN "payload_hash" text;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD COLUMN "status" text DEFAULT 'done' NOT NULL;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD COLUMN "response" jsonb;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "sequence" bigint;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "attachment_intents" ADD CONSTRAINT "attachment_intents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_reservations" ADD CONSTRAINT "budget_reservations_node_id_provider_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."provider_nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_inbox" ADD CONSTRAINT "conversation_inbox_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_inbox" ADD CONSTRAINT "conversation_inbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_streams" ADD CONSTRAINT "conversation_streams_conversation_id_matches_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_events" ADD CONSTRAINT "message_events_conversation_id_matches_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_quota_samples" ADD CONSTRAINT "provider_quota_samples_node_id_provider_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."provider_nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attachment_intents_key_unique" ON "attachment_intents" USING btree ("object_key");--> statement-breakpoint
CREATE INDEX "attachment_intents_user_idx" ON "attachment_intents" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "attachment_intents_status_expiry_idx" ON "attachment_intents" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "budget_reservations_node_expiry_idx" ON "budget_reservations" USING btree ("node_id","expires_at");--> statement-breakpoint
CREATE INDEX "conversation_inbox_user_activity_idx" ON "conversation_inbox" USING btree ("user_id","last_activity_at" desc);--> statement-breakpoint
CREATE INDEX "deletion_jobs_status_available_idx" ON "deletion_jobs" USING btree ("status","available_at");--> statement-breakpoint
CREATE UNIQUE INDEX "deletion_jobs_pending_key_unique" ON "deletion_jobs" USING btree ("object_key") WHERE "deletion_jobs"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "message_events_conversation_sequence_unique" ON "message_events" USING btree ("conversation_id","sequence");--> statement-breakpoint
CREATE INDEX "message_events_conversation_created_idx" ON "message_events" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "outbox_events_status_available_idx" ON "outbox_events" USING btree ("status","available_at");--> statement-breakpoint
CREATE INDEX "outbox_events_created_idx" ON "outbox_events" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_nodes_kind_name_unique" ON "provider_nodes" USING btree ("kind","name");--> statement-breakpoint
CREATE INDEX "provider_nodes_state_idx" ON "provider_nodes" USING btree ("state");--> statement-breakpoint
CREATE INDEX "provider_quota_samples_node_dimension_idx" ON "provider_quota_samples" USING btree ("node_id","dimension","measured_at");--> statement-breakpoint
-- Before enforcing one active pairing per person, close any legacy duplicate
-- active threads (old pairing race). Keep the newest thread per person.
WITH ranked AS (
  SELECT id,
    row_number() OVER (
      PARTITION BY uid ORDER BY created_at DESC, id DESC
    ) AS rn
  FROM (
    SELECT id, user_a AS uid, created_at FROM anon_threads WHERE status = 'active'
    UNION ALL
    SELECT id, user_b AS uid, created_at FROM anon_threads WHERE status = 'active'
  ) pairs
),
dupes AS (
  SELECT id FROM ranked WHERE rn > 1
)
UPDATE anon_threads SET status = 'ended', ended_at = COALESCE(ended_at, now())
WHERE id IN (SELECT id FROM dupes) AND status = 'active';
--> statement-breakpoint
CREATE UNIQUE INDEX "anon_threads_one_active_a" ON "anon_threads" USING btree ("user_a") WHERE "anon_threads"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "anon_threads_one_active_b" ON "anon_threads" USING btree ("user_b") WHERE "anon_threads"."status" = 'active';--> statement-breakpoint
CREATE INDEX "idempotency_keys_created_idx" ON "idempotency_keys" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "messages_match_sequence_idx" ON "messages" USING btree ("match_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_client_unique" ON "messages" USING btree ("match_id","sender","client_id") WHERE "messages"."client_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_match_sequence_unique" ON "messages" USING btree ("match_id","sequence") WHERE "messages"."sequence" is not null;--> statement-breakpoint
CREATE INDEX "messages_sender_created_idx" ON "messages" USING btree ("sender","created_at");--> statement-breakpoint
CREATE INDEX "messages_media_key_idx" ON "messages" USING btree ("media_key");--> statement-breakpoint
-- Backfill: preserve original message ids and timestamps; assign the per-conversation
-- sequence in the only stable order available on old rows (created_at, id).
WITH numbered AS (
  SELECT id, row_number() OVER (PARTITION BY match_id ORDER BY created_at, id) AS seq
  FROM messages
)
UPDATE messages m SET sequence = n.seq FROM numbered n WHERE m.id = n.id;
--> statement-breakpoint
INSERT INTO conversation_streams (conversation_id, last_sequence, min_replay_sequence, updated_at)
SELECT m.id, COALESCE(MAX(msg.sequence), 0), 1, now()
FROM matches m LEFT JOIN messages msg ON msg.match_id = m.id
GROUP BY m.id
ON CONFLICT (conversation_id) DO NOTHING;
--> statement-breakpoint
INSERT INTO message_events (event_id, conversation_id, sequence, type, entity_id, actor_id, revision, payload, created_at)
SELECT gen_random_uuid(), msg.match_id, msg.sequence, 'message.created', msg.id, msg.sender, msg.revision,
  jsonb_strip_nulls(jsonb_build_object(
    'messageId', msg.id, 'senderId', msg.sender, 'kind', msg.kind, 'body', msg.body,
    'mediaKey', msg.media_key, 'mediaMime', msg.media_mime, 'durationMs', msg.duration_ms,
    'deletedAt', msg.deleted_at, 'editedAt', msg.edited_at
  )),
  msg.created_at
FROM messages msg
WHERE msg.sequence IS NOT NULL
ON CONFLICT (conversation_id, sequence) DO NOTHING;
--> statement-breakpoint
WITH last_msg AS (
  SELECT DISTINCT ON (match_id) match_id, id, sender, body, kind, created_at, deleted_at
  FROM messages ORDER BY match_id, sequence DESC
)
INSERT INTO conversation_inbox (match_id, user_id, last_activity_at, last_message_at, last_message_id, last_preview, last_from_me, last_kind, unread_count, last_read_sequence, last_delivered_sequence, revision, updated_at)
SELECT m.id, u.uid,
  COALESCE(lm.created_at, m.created_at),
  lm.created_at,
  lm.id,
  CASE WHEN lm.deleted_at IS NOT NULL THEN NULL ELSE lm.body END,
  COALESCE(lm.sender = u.uid, false),
  lm.kind,
  COALESCE(un.cnt, 0),
  COALESCE(rd.read_seq, 0),
  COALESCE(rd.read_seq, 0),
  0,
  now()
FROM matches m
CROSS JOIN LATERAL (VALUES (m.user_a), (m.user_b)) AS u(uid)
LEFT JOIN last_msg lm ON lm.match_id = m.id
LEFT JOIN LATERAL (
  SELECT count(*)::int AS cnt FROM messages msg
  WHERE msg.match_id = m.id AND msg.sender <> u.uid AND msg.read_at IS NULL
) un ON true
LEFT JOIN LATERAL (
  SELECT max(msg.sequence) AS read_seq FROM messages msg
  WHERE msg.match_id = m.id AND msg.sender <> u.uid AND msg.read_at IS NOT NULL
) rd ON true
ON CONFLICT (match_id, user_id) DO NOTHING;
--> statement-breakpoint
INSERT INTO deletion_jobs (subject_type, subject_id, object_key, reason, status, created_at)
SELECT 'object', user_id, object_key, 'legacy orphan: ' || reason, 'pending', created_at
FROM media_orphans
ON CONFLICT DO NOTHING;
