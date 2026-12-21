-- ChatMesh Phase 4C: application DatabaseMesh routing, incremental recovery log
-- and standby replication state. The change log captures durable row changes
-- made inside a routed writer transaction (chatmesh.partition_key / writer_epoch
-- session settings). It is deliberately excluded from ownership-transfer copies.

CREATE TABLE IF NOT EXISTS "replication_changes" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "partition_key" text NOT NULL,
  "epoch" bigint NOT NULL,
  "table_name" text NOT NULL,
  "op" text NOT NULL,
  "row_key" text NOT NULL,
  "row_data" jsonb,
  "old_data" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "replication_changes_partition_epoch_idx"
  ON "replication_changes" USING btree ("partition_key", "epoch", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "replication_changes_created_idx"
  ON "replication_changes" USING btree ("created_at");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "partition_replication_state" (
  "partition_key" text NOT NULL,
  "target_node_id" uuid NOT NULL,
  "writer_node_id" uuid NOT NULL,
  "writer_epoch" bigint NOT NULL,
  "last_change_id" bigint DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("partition_key", "target_node_id")
);--> statement-breakpoint

CREATE OR REPLACE FUNCTION chatmesh_capture_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rec jsonb;
  row_key text;
BEGIN
  IF current_setting('chatmesh.replication_apply', true) = '1' THEN
    RETURN NULL;
  END IF;
  IF current_setting('chatmesh.partition_key', true) IS NULL
     OR current_setting('chatmesh.partition_key', true) = '' THEN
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
  INSERT INTO replication_changes
    (partition_key, epoch, table_name, op, row_key, row_data, old_data)
  VALUES (
    current_setting('chatmesh.partition_key', true),
    coalesce(nullif(current_setting('chatmesh.writer_epoch', true), '')::bigint, 1),
    TG_TABLE_NAME,
    substr(TG_OP, 1, 1),
    row_key,
    CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE rec END,
    CASE WHEN TG_OP = 'DELETE' THEN rec ELSE NULL END
  );
  RETURN NULL;
END;
$$;--> statement-breakpoint

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'matches', 'messages', 'message_events', 'conversation_streams',
    'conversation_inbox', 'outbox_events', 'outbox_deliveries', 'message_hides',
    'deletion_jobs', 'attachment_intents', 'mutes', 'blocks', 'sessions',
    'realtime_sessions', 'budget_reservations'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS chatmesh_capture_change ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER chatmesh_capture_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION chatmesh_capture_change()',
      t
    );
  END LOOP;
END;
$$;--> statement-breakpoint
