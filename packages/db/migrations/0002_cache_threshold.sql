ALTER TABLE "teams" ALTER COLUMN "cache_threshold" SET DEFAULT 0.9;--> statement-breakpoint
-- Teams on the old default follow the new one. A team with a value of its own keeps it.
UPDATE "teams" SET "cache_threshold" = 0.9, "revision" = "revision" + 1 WHERE "cache_threshold" = 0.95::real;
