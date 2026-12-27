ALTER TABLE "budgets" ADD COLUMN "eval_limit_mc" bigint;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "purpose" text;--> statement-breakpoint
CREATE INDEX "ledger_eval_idx" ON "ledger_entries" USING btree ("team_id","period_key") WHERE "ledger_entries"."purpose" = 'eval';--> statement-breakpoint
UPDATE "budgets" SET "eval_limit_mc" = "limit_mc" / 10 WHERE "limit_mc" IS NOT NULL;--> statement-breakpoint
UPDATE "budgets" b SET "eval_limit_mc" = 0 FROM "teams" t WHERE t."id" = b."team_id" AND t."created_via_eval_hook" AND b."limit_mc" IS NOT NULL;--> statement-breakpoint
UPDATE "budgets" SET "eval_limit_mc" = least("limit_mc", CASE "period" WHEN 'daily' THEN 20000000 ELSE 100000000 END) WHERE "team_id" = 'team_refund_agent' AND "limit_mc" IS NOT NULL;
