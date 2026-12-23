-- B93 distributed outbox dispatch coordination lease.
-- One short-lived coordinator lease avoids every message request running a
-- full outbox sweep concurrently. Row-level outbox leases remain the source of
-- delivery safety; this lease is only an amplification bound.
CREATE TABLE IF NOT EXISTS "outbox_dispatch_leases" (
  "lease_name" text PRIMARY KEY,
  "holder" text NOT NULL,
  "acquired_at" timestamp with time zone NOT NULL DEFAULT now(),
  "expires_at" timestamp with time zone NOT NULL
);
