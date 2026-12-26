-- Final staging hardening: one coalesced pending realtime hint per recipient.
-- Notification hints in outbox_events are disposable "sync now" triggers, not
-- durable business work (messages/events/inbox, deletion_jobs, media cleanup
-- and moderation rows are untouched). Remove duplicate pending hints created
-- while an older hint was in retry/offline backoff, then enforce the invariant.
WITH ranked AS (
  SELECT id,
    row_number() OVER (PARTITION BY dedupe_key ORDER BY created_at DESC, id DESC) AS rn
  FROM outbox_events
  WHERE status = 'pending' AND dedupe_key IS NOT NULL
)
DELETE FROM outbox_events e
USING ranked r
WHERE e.id = r.id AND r.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "outbox_events_pending_dedupe_unique"
ON "outbox_events" USING btree ("dedupe_key")
WHERE "outbox_events"."status" = 'pending' AND "outbox_events"."dedupe_key" IS NOT NULL;
