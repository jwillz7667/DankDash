-- ============================================================================
-- DankDash — 0032_metrc_workers
--
-- Audit 2026-12-02 remediation, work package metrc-workers.
--
-- 1. metrc_transactions (audit C-3, H-6, H-7, H-9):
--    - `lease_token`: per-row claim token. The reporting worker claims one
--      row at a time and every outcome write is fenced on
--      `WHERE lease_token = $token`, so a tick whose lease expired can no
--      longer overwrite the outcome of the tick that re-claimed the row.
--    - `outcome_unknown_since`: set when a POST may have reached Metrc
--      without us seeing the answer (post-send timeout, reset, 502/504).
--      While set, the worker looks the receipt up before any re-POST.
--    - `escalated_at`: stamped when a terminal failure was escalated to a
--      human, so escalation fires once per row.
--    - `escalation_attempts` / `escalation_next_attempt_at`: backoff for
--      escalations that could not be delivered (no email provider, every
--      recipient failed), so an undeliverable alert is retried on a
--      widening schedule instead of writing failed notification rows
--      every minute.
--    - `metrc_transactions_receipt_id_idx`: reconciliation looks rows up by
--      the receipt they already consumed. Deliberately not UNIQUE: rows
--      written by the pre-fix matcher may share a receipt id, and this
--      migration must not delete or rewrite them. The worker refuses to
--      assign an already-consumed id going forward.
--
-- 2. driver_location_history (audit L-5, H-20):
--    - `ingest_key`: the Redis stream entry id that produced the row. A
--      unique index on (ingest_key, recorded_at) (the partition key must be
--      part of any unique index on a partitioned table) makes redelivered
--      stream entries a no-op instead of duplicate trail points. Existing
--      rows keep NULL, and NULLs never conflict.
--
-- Additive only. No data is rewritten.
-- ============================================================================

ALTER TABLE "metrc_transactions" ADD COLUMN IF NOT EXISTS "lease_token" uuid;
--> statement-breakpoint
ALTER TABLE "metrc_transactions" ADD COLUMN IF NOT EXISTS "outcome_unknown_since" timestamptz;
--> statement-breakpoint
ALTER TABLE "metrc_transactions" ADD COLUMN IF NOT EXISTS "escalated_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "metrc_transactions" ADD COLUMN IF NOT EXISTS "escalation_attempts" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "metrc_transactions" ADD COLUMN IF NOT EXISTS "escalation_next_attempt_at" timestamptz;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "metrc_transactions_receipt_id_idx"
  ON "metrc_transactions" ("metrc_receipt_id")
  WHERE "metrc_receipt_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "metrc_transactions_unescalated_failed_idx"
  ON "metrc_transactions" ("updated_at")
  WHERE "status" = 'failed' AND "escalated_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "driver_location_history" ADD COLUMN IF NOT EXISTS "ingest_key" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "dlh_ingest_key_unique"
  ON "driver_location_history" ("ingest_key", "recorded_at");
