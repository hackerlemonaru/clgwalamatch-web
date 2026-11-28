CREATE TABLE "anon_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"thread_id" uuid NOT NULL,
	"sender" text NOT NULL,
	"body" varchar(1000) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "anon_queue" (
	"user_id" text PRIMARY KEY NOT NULL,
	"topic" text DEFAULT 'anything' NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "anon_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_a" text NOT NULL,
	"user_b" text NOT NULL,
	"topic" text DEFAULT 'anything' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"ended_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "anon_threads_ordered_pair_check" CHECK ("anon_threads"."user_a" < "anon_threads"."user_b"),
	CONSTRAINT "anon_threads_no_self_check" CHECK ("anon_threads"."user_a" <> "anon_threads"."user_b")
);
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "banner_key" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "audience" text DEFAULT 'metro' NOT NULL;--> statement-breakpoint
ALTER TABLE "anon_messages" ADD CONSTRAINT "anon_messages_thread_id_anon_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."anon_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anon_messages" ADD CONSTRAINT "anon_messages_sender_users_id_fk" FOREIGN KEY ("sender") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anon_queue" ADD CONSTRAINT "anon_queue_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anon_threads" ADD CONSTRAINT "anon_threads_user_a_users_id_fk" FOREIGN KEY ("user_a") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anon_threads" ADD CONSTRAINT "anon_threads_user_b_users_id_fk" FOREIGN KEY ("user_b") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anon_threads" ADD CONSTRAINT "anon_threads_ended_by_users_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "anon_messages_thread_created_idx" ON "anon_messages" USING btree ("thread_id","created_at");--> statement-breakpoint
CREATE INDEX "anon_threads_user_a_idx" ON "anon_threads" USING btree ("user_a","created_at");--> statement-breakpoint
CREATE INDEX "anon_threads_user_b_idx" ON "anon_threads" USING btree ("user_b","created_at");