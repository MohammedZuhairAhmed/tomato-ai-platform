CREATE TABLE "shadow_tests" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"model_id" text NOT NULL,
	"percent" integer NOT NULL,
	"daily_limit_mc" bigint NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "shadow_votes" (
	"test_id" text NOT NULL,
	"trace_id" text NOT NULL,
	"voter" text NOT NULL,
	"choice" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shadow_votes_test_id_trace_id_voter_pk" PRIMARY KEY("test_id","trace_id","voter")
);
--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "shadow" jsonb;--> statement-breakpoint
ALTER TABLE "shadow_tests" ADD CONSTRAINT "shadow_tests_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shadow_votes" ADD CONSTRAINT "shadow_votes_test_id_shadow_tests_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."shadow_tests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shadow_tests_team_idx" ON "shadow_tests" USING btree ("team_id","created_at");