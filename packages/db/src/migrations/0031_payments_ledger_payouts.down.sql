-- Rollback for 0031_payments_ledger_payouts.
--
-- The forward migration and the code that ships with it write ledger rows tied
-- to a payout (driver cashout debits, their clearing legs, and the reversal
-- legs written when such a payout fails). The pre-0031 code computes cashout
-- balances from delivered orders and pays drivers by window, so those rows
-- would double-count under it. They are removed here with the append-only
-- trigger disabled for the duration of the statement; nothing else in the
-- ledger is touched.
--
-- Re-adding payouts_recipient_period_uq fails loudly if the new code created
-- two payouts for one recipient with the same period dates (a catch-up run);
-- resolve those rows by hand before rolling back.
ALTER TABLE "ledger_entries" DISABLE TRIGGER "ledger_entries_no_update";
--> statement-breakpoint
DELETE FROM "ledger_entries" WHERE payout_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "ledger_entries" ENABLE TRIGGER "ledger_entries_no_update";
--> statement-breakpoint
UPDATE "payouts"
SET status = 'pending', failure_reason = NULL
WHERE status = 'canceled' AND failure_reason = 'superseded_by_unpaid_ledger_payouts';
--> statement-breakpoint
ALTER TABLE "payouts" DROP COLUMN IF EXISTS "dispatch_bank_account_ref";
--> statement-breakpoint
DROP INDEX IF EXISTS "refunds_pending_retry_idx";
--> statement-breakpoint
DROP INDEX IF EXISTS "refunds_one_open_automatic_uq";
--> statement-breakpoint
ALTER TABLE "refunds"
  DROP COLUMN IF EXISTS "finalize_attempted_at",
  DROP COLUMN IF EXISTS "automatic";
--> statement-breakpoint
ALTER TABLE "webhook_events_processed"
  DROP CONSTRAINT IF EXISTS "webhook_events_processed_status_chk",
  DROP COLUMN IF EXISTS "updated_at",
  DROP COLUMN IF EXISTS "last_error",
  DROP COLUMN IF EXISTS "attempts",
  DROP COLUMN IF EXISTS "status";
--> statement-breakpoint
DROP INDEX IF EXISTS "payment_transactions_review_idx";
--> statement-breakpoint
ALTER TABLE "payment_transactions"
  DROP COLUMN IF EXISTS "review_reason",
  DROP COLUMN IF EXISTS "review_required_at";
--> statement-breakpoint
ALTER TABLE "payouts"
  ADD CONSTRAINT "payouts_recipient_period_uq"
  UNIQUE ("recipient_type", "recipient_id", "period_start", "period_end");
--> statement-breakpoint
DROP INDEX IF EXISTS "ledger_payout_idx";
--> statement-breakpoint
DROP TABLE IF EXISTS "payout_ledger_allocations";
