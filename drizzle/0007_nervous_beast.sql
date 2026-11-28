CREATE TABLE "samachar_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"user_id" text,
	"body" varchar(280) NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "samachar_comments" ADD CONSTRAINT "samachar_comments_post_id_samachar_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."samachar_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samachar_comments" ADD CONSTRAINT "samachar_comments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "samachar_comments_post_idx" ON "samachar_comments" USING btree ("post_id","created_at");