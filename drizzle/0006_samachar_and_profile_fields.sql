CREATE TABLE "samachar_audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" text,
	"action" text NOT NULL,
	"post_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "samachar_posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text,
	"college_id" integer,
	"branch_flair" text,
	"section" text NOT NULL,
	"heading" varchar(50) NOT NULL,
	"body" varchar(600) NOT NULL,
	"upvotes" integer DEFAULT 0 NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "samachar_posts_section_check" CHECK ("samachar_posts"."section" in ('gossip','notice','appreciation','rant','question'))
);
--> statement-breakpoint
CREATE TABLE "samachar_reactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"emoji" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "samachar_reactions_emoji_check" CHECK ("samachar_reactions"."emoji" in ('😂','💀','👀','🥲','❤️'))
);
--> statement-breakpoint
CREATE TABLE "samachar_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"reporter_id" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "samachar_reports_reason_check" CHECK ("samachar_reports"."reason" in ('abusive','harassment','defamatory','spam'))
);
--> statement-breakpoint
CREATE TABLE "samachar_upvotes" (
	"post_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "samachar_upvotes_post_id_user_id_pk" PRIMARY KEY("post_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "living" text;--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "games" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "samachar_audit_log" ADD CONSTRAINT "samachar_audit_log_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samachar_posts" ADD CONSTRAINT "samachar_posts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samachar_reactions" ADD CONSTRAINT "samachar_reactions_post_id_samachar_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."samachar_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samachar_reactions" ADD CONSTRAINT "samachar_reactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samachar_reports" ADD CONSTRAINT "samachar_reports_post_id_samachar_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."samachar_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samachar_reports" ADD CONSTRAINT "samachar_reports_reporter_id_users_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samachar_upvotes" ADD CONSTRAINT "samachar_upvotes_post_id_samachar_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."samachar_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samachar_upvotes" ADD CONSTRAINT "samachar_upvotes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "samachar_audit_log_created_idx" ON "samachar_audit_log" USING btree ("created_at" desc);--> statement-breakpoint
CREATE INDEX "samachar_posts_created_idx" ON "samachar_posts" USING btree ("created_at" desc);--> statement-breakpoint
CREATE INDEX "samachar_posts_upvotes_idx" ON "samachar_posts" USING btree ("upvotes" desc);--> statement-breakpoint
CREATE INDEX "samachar_posts_hidden_created_idx" ON "samachar_posts" USING btree ("hidden","created_at" desc);--> statement-breakpoint
CREATE UNIQUE INDEX "samachar_reactions_post_user_unique" ON "samachar_reactions" USING btree ("post_id","user_id");--> statement-breakpoint
CREATE INDEX "samachar_reactions_post_idx" ON "samachar_reactions" USING btree ("post_id");--> statement-breakpoint
CREATE UNIQUE INDEX "samachar_reports_post_reporter_unique" ON "samachar_reports" USING btree ("post_id","reporter_id");--> statement-breakpoint
CREATE INDEX "samachar_reports_post_idx" ON "samachar_reports" USING btree ("post_id");