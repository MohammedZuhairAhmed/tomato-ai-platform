CREATE TABLE "admin_sessions" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admin_users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"key_hash" text NOT NULL,
	"key_prefix" text NOT NULL,
	"team_id" text NOT NULL,
	"name" text NOT NULL,
	"rpm" integer,
	"revision" bigint DEFAULT 1 NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"reason" text DEFAULT '' NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "balances" (
	"team_id" text NOT NULL,
	"period" text NOT NULL,
	"period_key" text NOT NULL,
	"limit_mc" bigint,
	"limit_tokens" bigint,
	"top_up_mc" bigint DEFAULT 0 NOT NULL,
	"carried_mc" bigint DEFAULT 0 NOT NULL,
	"carried_tokens" bigint DEFAULT 0 NOT NULL,
	"spent_mc" bigint DEFAULT 0 NOT NULL,
	"spent_tokens" bigint DEFAULT 0 NOT NULL,
	"seq" bigint DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "balances_team_id_period_pk" PRIMARY KEY("team_id","period")
);
--> statement-breakpoint
CREATE TABLE "budgets" (
	"team_id" text NOT NULL,
	"period" text NOT NULL,
	"limit_mc" bigint,
	"limit_tokens" bigint,
	CONSTRAINT "budgets_team_id_period_pk" PRIMARY KEY("team_id","period")
);
--> statement-breakpoint
CREATE TABLE "cache_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"cache_epoch" text NOT NULL,
	"system_hash" text NOT NULL,
	"prompt_ref" text NOT NULL,
	"route" text NOT NULL,
	"context_hash" text NOT NULL,
	"params_hash" text NOT NULL,
	"question" text NOT NULL,
	"guard_tokens" text NOT NULL,
	"embedding" vector(1536) NOT NULL,
	"response" jsonb NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"hit_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "config_outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"topic" text NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "consumer_offsets" (
	"consumer_group" text NOT NULL,
	"topic" text NOT NULL,
	"partition" integer NOT NULL,
	"next_offset" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consumer_offsets_consumer_group_topic_partition_pk" PRIMARY KEY("consumer_group","topic","partition")
);
--> statement-breakpoint
CREATE TABLE "demo_escalations" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "demo_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_name" text NOT NULL,
	"customer_phone" text NOT NULL,
	"customer_email" text NOT NULL,
	"item" text NOT NULL,
	"amount_inr" integer NOT NULL,
	"status" text NOT NULL,
	"ordered_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	"refunded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "demo_refunds" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"amount_inr" integer NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "eval_cases" (
	"id" text PRIMARY KEY NOT NULL,
	"dataset_id" text NOT NULL,
	"name" text NOT NULL,
	"input" jsonb NOT NULL,
	"expected" jsonb NOT NULL,
	"critical" boolean DEFAULT false NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "eval_datasets" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eval_datasets_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "eval_results" (
	"run_id" text NOT NULL,
	"case_id" text NOT NULL,
	"version" integer NOT NULL,
	"model" text NOT NULL,
	"passed" boolean NOT NULL,
	"scores" jsonb NOT NULL,
	"decision" text,
	"output" text DEFAULT '' NOT NULL,
	"latency_ms" integer NOT NULL,
	"cost_mc" bigint NOT NULL,
	"tokens" integer DEFAULT 0 NOT NULL,
	"trace_id" text,
	"error" text,
	CONSTRAINT "eval_results_run_id_case_id_version_model_pk" PRIMARY KEY("run_id","case_id","version","model")
);
--> statement-breakpoint
CREATE TABLE "eval_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"dataset_id" text NOT NULL,
	"prompt_id" text NOT NULL,
	"versions" jsonb NOT NULL,
	"models" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"done" integer DEFAULT 0 NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"summary" jsonb,
	"error" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"event_id" text NOT NULL,
	"line" integer DEFAULT 0 NOT NULL,
	"team_id" text NOT NULL,
	"kind" text NOT NULL,
	"period" text,
	"period_key" text,
	"amount_mc" bigint NOT NULL,
	"tokens" bigint DEFAULT 0 NOT NULL,
	"provider" text,
	"model" text,
	"pricing_version" text,
	"trace_id" text,
	"actor" text,
	"detail" jsonb,
	"ts" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entries_event_id_line_pk" PRIMARY KEY("event_id","line")
);
--> statement-breakpoint
CREATE TABLE "platform_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prompt_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"prompt_id" text NOT NULL,
	"action" text NOT NULL,
	"from_version" integer,
	"to_version" integer,
	"mode" text,
	"migration_note" text,
	"actor" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"eval_run_id" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prompt_versions" (
	"prompt_id" text NOT NULL,
	"version" integer NOT NULL,
	"template" text NOT NULL,
	"variables" jsonb NOT NULL,
	"sha256" text NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prompt_versions_prompt_id_version_pk" PRIMARY KEY("prompt_id","version")
);
--> statement-breakpoint
CREATE TABLE "prompts" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"live_version" integer,
	"revision" bigint DEFAULT 1 NOT NULL,
	"revoked_versions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"critical" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prompts_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "rate_cards" (
	"pricing_version" text PRIMARY KEY NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"fx_usd_inr" real NOT NULL,
	"markup" real DEFAULT 0 NOT NULL,
	"models" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "teams" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"routing" jsonb NOT NULL,
	"rpm" integer NOT NULL,
	"tpm" integer,
	"pii" jsonb NOT NULL,
	"cache_enabled" boolean DEFAULT true NOT NULL,
	"cache_ttl_s" integer DEFAULT 3600 NOT NULL,
	"cache_threshold" real DEFAULT 0.95 NOT NULL,
	"cache_epoch" integer DEFAULT 1 NOT NULL,
	"blocked_topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"registry_only" boolean DEFAULT false NOT NULL,
	"pii_rehydrate" boolean DEFAULT true NOT NULL,
	"payload_logging" boolean DEFAULT true NOT NULL,
	"allowed_providers" jsonb,
	"output_schema" jsonb,
	"max_output_tokens" integer,
	"created_via_eval_hook" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "teams_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_user_id_admin_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."admin_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "balances" ADD CONSTRAINT "balances_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_refunds" ADD CONSTRAINT "demo_refunds_order_id_demo_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."demo_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_cases" ADD CONSTRAINT "eval_cases_dataset_id_eval_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."eval_datasets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_run_id_eval_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."eval_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_case_id_eval_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."eval_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_dataset_id_eval_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."eval_datasets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_prompt_id_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."prompts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompt_events" ADD CONSTRAINT "prompt_events_prompt_id_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."prompts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompt_versions" ADD CONSTRAINT "prompt_versions_prompt_id_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."prompts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_keys_team_idx" ON "api_keys" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "audit_log_at_idx" ON "audit_log" USING btree ("at");--> statement-breakpoint
CREATE INDEX "balances_period_idx" ON "balances" USING btree ("period","period_key");--> statement-breakpoint
CREATE INDEX "cache_entries_lookup_idx" ON "cache_entries" USING btree ("team_id","system_hash","context_hash","params_hash");--> statement-breakpoint
CREATE INDEX "cache_entries_expiry_idx" ON "cache_entries" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "config_outbox_unpublished_idx" ON "config_outbox" USING btree ("id") WHERE "config_outbox"."published_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "demo_refunds_order_idx" ON "demo_refunds" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "eval_cases_dataset_idx" ON "eval_cases" USING btree ("dataset_id");--> statement-breakpoint
CREATE INDEX "eval_runs_prompt_idx" ON "eval_runs" USING btree ("prompt_id","created_at");--> statement-breakpoint
CREATE INDEX "ledger_team_ts_idx" ON "ledger_entries" USING btree ("team_id","ts");--> statement-breakpoint
CREATE INDEX "ledger_ts_idx" ON "ledger_entries" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "prompt_events_prompt_idx" ON "prompt_events" USING btree ("prompt_id","id");--> statement-breakpoint
-- Kept inside the row instead of in a side table, so that comparing many vectors reads far fewer pages.
ALTER TABLE "cache_entries" ALTER COLUMN "embedding" SET STORAGE PLAIN;
