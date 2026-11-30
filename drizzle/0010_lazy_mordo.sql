-- Existing rows first: two open calls for the same match would make the unique
-- index below fail outright. Keep the newest open row per match and close the
-- rest — they are, by definition, unreachable rings or abandoned sessions.
UPDATE "calls" SET status = 'ended', ended_at = now()
WHERE status IN ('ringing','active')
  AND id NOT IN (
    SELECT DISTINCT ON (match_id) id FROM "calls"
    WHERE status IN ('ringing','active')
    ORDER BY match_id, created_at DESC
  );--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "calls_one_open_per_match" ON "calls" USING btree ("match_id") WHERE "calls"."status" in ('ringing','active');
