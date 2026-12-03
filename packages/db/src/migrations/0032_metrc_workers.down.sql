-- Rollback for 0032_metrc_workers.
-- Drops the lease/escalation bookkeeping and the location ingest key. The
-- dropped columns only hold worker bookkeeping (lease tokens, escalation
-- stamps, stream entry ids); no business data is lost.
DROP INDEX IF EXISTS "dlh_ingest_key_unique";
--> statement-breakpoint
ALTER TABLE "driver_location_history" DROP COLUMN IF EXISTS "ingest_key";
--> statement-breakpoint
DROP INDEX IF EXISTS "metrc_transactions_unescalated_failed_idx";
--> statement-breakpoint
DROP INDEX IF EXISTS "metrc_transactions_receipt_id_idx";
--> statement-breakpoint
ALTER TABLE "metrc_transactions" DROP COLUMN IF EXISTS "escalation_next_attempt_at";
--> statement-breakpoint
ALTER TABLE "metrc_transactions" DROP COLUMN IF EXISTS "escalation_attempts";
--> statement-breakpoint
ALTER TABLE "metrc_transactions" DROP COLUMN IF EXISTS "escalated_at";
--> statement-breakpoint
ALTER TABLE "metrc_transactions" DROP COLUMN IF EXISTS "outcome_unknown_since";
--> statement-breakpoint
ALTER TABLE "metrc_transactions" DROP COLUMN IF EXISTS "lease_token";
