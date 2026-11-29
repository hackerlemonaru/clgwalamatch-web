CREATE TABLE "calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"match_id" uuid NOT NULL,
	"caller_id" text NOT NULL,
	"callee_id" text NOT NULL,
	"kind" text DEFAULT 'voice' NOT NULL,
	"status" text DEFAULT 'ringing' NOT NULL,
	"provider_id" text NOT NULL,
	"provider_url" text NOT NULL,
	"room" text NOT NULL,
	"switched_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "calls_kind_check" CHECK ("calls"."kind" in ('voice','video')),
	CONSTRAINT "calls_status_check" CHECK ("calls"."status" in ('ringing','active','declined','ended','missed'))
);
--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_match_id_matches_id_fk" FOREIGN KEY ("match_id") REFERENCES "public"."matches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_caller_id_users_id_fk" FOREIGN KEY ("caller_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_callee_id_users_id_fk" FOREIGN KEY ("callee_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calls_match_created_idx" ON "calls" USING btree ("match_id","created_at" desc);--> statement-breakpoint
CREATE INDEX "calls_callee_status_idx" ON "calls" USING btree ("callee_id","status","created_at" desc);