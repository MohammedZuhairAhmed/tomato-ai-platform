ALTER TABLE "eval_cases" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD COLUMN "team_id" text;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD COLUMN "prompt_id" text;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD COLUMN "kind" text DEFAULT 'refund_agent' NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD COLUMN "tools" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD COLUMN "pass" jsonb DEFAULT '{"min_accuracy":0,"tolerance":0.02}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD COLUMN "models" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD COLUMN "auto_run" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "eval_results" ADD COLUMN "tool_calls" jsonb;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD COLUMN "pack_revision" integer;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD COLUMN "case_ids" jsonb;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD COLUMN "tools" jsonb;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD COLUMN "auto_key" text;--> statement-breakpoint
ALTER TABLE "prompts" ADD COLUMN "team_id" text;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD CONSTRAINT "eval_datasets_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_datasets" ADD CONSTRAINT "eval_datasets_prompt_id_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."prompts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompts" ADD CONSTRAINT "prompts_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "eval_datasets_prompt_idx" ON "eval_datasets" USING btree ("prompt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "eval_runs_auto_idx" ON "eval_runs" USING btree ("auto_key");--> statement-breakpoint
UPDATE "prompts" SET "team_id" = 'team_refund_agent' WHERE "name" = 'refund-resolution' AND EXISTS (SELECT 1 FROM "teams" WHERE "id" = 'team_refund_agent');--> statement-breakpoint
UPDATE "eval_datasets" d SET "prompt_id" = p."id", "team_id" = p."team_id", "models" = '["gpt-6-luna","claude-haiku-5-5"]'::jsonb, "pass" = '{"min_accuracy":0,"tolerance":0.02,"or_one_case":true}'::jsonb FROM "prompts" p WHERE d."id" = 'dataset_refund_queries' AND p."name" = 'refund-resolution';
