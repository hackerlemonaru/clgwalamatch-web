-- ChatMesh Phase 4C final hardening (B89-B92).

-- ---------------------------------------------------------------------------
-- B89: transactionally correct replication cursor. Changes are ordered by
-- (xact_id, id), never by bigserial id alone. A cursor stores both values so
-- an earlier xid that allocated a later change id is never skipped and a
-- later xid that owns an earlier change id cannot be passed over.
-- ---------------------------------------------------------------------------
ALTER TABLE "replication_target_checkpoints"
  ADD COLUMN IF NOT EXISTS "last_change_xid" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "partition_replication_state"
  ADD COLUMN IF NOT EXISTS "last_change_xid" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "replication_changes_partition_xid_idx"
  ON "replication_changes" ("partition_key", "epoch", "xact_id", "id");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- B90: authority expiry is enforced at COMMIT time with a deferred constraint
-- trigger on captured tables. A transaction that started before lease expiry
-- but commits after expiry rolls back; failover no longer depends on a fixed
-- in-flight grace window.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION chatmesh_assert_commit_authority() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  p_epoch text;
  p_token text;
  p_until_ms text;
  current_epoch bigint;
  current_token text;
BEGIN
  IF current_setting('chatmesh.replication_apply', true) = '1' THEN
    RETURN NULL;
  END IF;
  p_until_ms := current_setting('chatmesh.authority_valid_until_ms', true);
  IF p_until_ms IS NULL OR p_until_ms = '' THEN
    RETURN NULL;
  END IF;
  p_epoch := current_setting('chatmesh.writer_epoch', true);
  p_token := current_setting('chatmesh.writer_fencing_token', true);
  IF p_epoch IS NULL OR p_epoch = '' THEN
    RAISE EXCEPTION 'chatmesh_writer_authority_missing_epoch' USING ERRCODE = 'P0001';
  END IF;
  SELECT active_epoch, fencing_token INTO current_epoch, current_token
    FROM writer_fences
   WHERE partition_key = current_setting('chatmesh.partition_key', true)
   FOR SHARE;
  IF current_epoch IS NULL THEN
    RAISE EXCEPTION 'chatmesh_unknown_partition' USING ERRCODE = 'P0001';
  END IF;
  IF current_epoch <> p_epoch::bigint THEN
    RAISE EXCEPTION 'chatmesh_stale_writer_epoch_commit: supplied=% active=%', p_epoch, current_epoch
      USING ERRCODE = 'P0001';
  END IF;
  IF p_token IS NOT NULL AND p_token <> ''
     AND coalesce(current_token, '') <> p_token THEN
    RAISE EXCEPTION 'chatmesh_stale_writer_token_commit' USING ERRCODE = 'P0001';
  END IF;
  -- Use clock_timestamp(), not transaction-start now(): a delayed transaction
  -- must observe its lease expiry at COMMIT time.
  IF (extract(epoch from clock_timestamp()) * 1000.0) > p_until_ms::double precision THEN
    RAISE EXCEPTION 'chatmesh_writer_authority_expired_commit: until_ms=%', p_until_ms
      USING ERRCODE = 'P0001';
  END IF;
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
    EXECUTE format('DROP TRIGGER IF EXISTS chatmesh_commit_authority ON %I', t);
    EXECUTE format(
      'CREATE CONSTRAINT TRIGGER chatmesh_commit_authority AFTER INSERT OR UPDATE OR DELETE ON %I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION chatmesh_assert_commit_authority()',
      t
    );
  END LOOP;
END;
$$;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- B91: explicit per-partition recovery policy. By default only one designated
-- recovery target is required per partition. An authoritative cloud database
-- stays the writer; NOVA-assisted recovery and encrypted offsite recovery are
-- separate modes and are never mandatory for normal cloud operation.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "partition_recovery_policies" (
  "partition_key" text PRIMARY KEY NOT NULL,
  "primary_target_node_id" uuid REFERENCES "public"."provider_nodes"("id") ON DELETE set null ON UPDATE no action,
  "recovery_mode" text DEFAULT 'standby' NOT NULL,
  "recovery_target_count" integer DEFAULT 1 NOT NULL,
  "nova_assisted" boolean DEFAULT false NOT NULL,
  "offsite_backup" boolean DEFAULT true NOT NULL,
  "notes" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "partition_recovery_policies_mode_check" CHECK ("recovery_mode" in ('standby','nova-recovery','offsite-backup','none')),
  CONSTRAINT "partition_recovery_policies_count_check" CHECK ("recovery_target_count" >= 0 AND "recovery_target_count" <= 2)
);--> statement-breakpoint
