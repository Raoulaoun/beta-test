ALTER TABLE "results" ADD COLUMN "beta_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "results" ADD COLUMN "beta_sync_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "results" ADD COLUMN "beta_sync_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "results" ADD COLUMN "beta_sync_error" text;