-- ============================================================================
-- DankDash — 0031_payments_ledger_payouts
--
-- Payments remediation for the 2026-12-02 red-team audit (C-2, H-11, H-14,
-- M-3, M-9, M-26). Four changes:
--
-- 1. payout_ledger_allocations — links each ledger entry to the payout that
--    paid it. The payout job now pays "every unpaid ledger entry" for a
--    recipient instead of a fixed Central-day window keyed on occurred_at, so a
--    settlement webhook that lands after the 03:00 run is paid by the next run
--    (H-14), refund-only days and negative nets carry forward until a later
--    positive balance draws them down (M-3), and a missed run is caught up
--    automatically (M-26). `ledger_entries` stays append-only (the
--    dankdash_block_mutation trigger is untouched): allocation lives in its
--    own table and the ledger_entry_id PRIMARY KEY makes "paid at most once" a
--    database guarantee. A failed payout deletes its allocation rows so the
--    entries become unpaid again.
--
-- 2. Drop payouts_recipient_period_uq. It existed for the old windowed job's
--    idempotency; idempotency now comes from the allocation PK plus a
--    per-recipient lock, and a catch-up run may legitimately create a second
--    payout for the same recipient on the same day.
--
-- 3. payment_transactions.review_required_at / review_reason — the flag the
--    payments module raises when a payment fails after the vendor accepted the
--    order, or a settlement cannot be distributed safely (M-9). Ops query the
--    partial index.
--
-- 4. webhook_events_processed.status / attempts / last_error / updated_at —
--    the dedup row now records whether the handler finished. A failed or
--    abandoned (stale 'processing') delivery is reclaimed by Aeropay's retry
--    instead of being acknowledged and lost (H-11). Existing rows were all
--    written by the old code after (or before) a handler ran; they default to
--    'processed', matching what the old code assumed.
--
-- Backfill (C-2, H-14):
--   a. Ledger entries already paid by a legacy windowed payout that reached
--      'processing' or 'completed' are allocated to it, so the new job never
--      pays them twice. Entries in windows whose payout failed, was skipped
--      (net <= 0) or never existed stay unpaid and are paid by the next run —
--      they were never paid out.
--   b. Legacy 'pending' windowed driver rows (no bank on file; nothing ever
--      dispatched them) are canceled with reason
--      'superseded_by_unpaid_ledger_payouts'. Their entries stay unpaid and
--      are paid once the driver links a bank.
--   c. Legacy instant cashouts (period dates before 2000-01-01 — the epoch
--      shim the cashout service used) that are pending / processing /
--      completed get the driver-ledger debit they never wrote, tagged with the
--      payout id, so the driver ledger is the single source of truth for what
--      a driver is still owed.
-- ============================================================================

CREATE TABLE "payout_ledger_allocations" (
  "ledger_entry_id"  uuid PRIMARY KEY REFERENCES "ledger_entries"("id") ON DELETE RESTRICT,
  "payout_id"        uuid NOT NULL REFERENCES "payouts"("id") ON DELETE CASCADE,
  "created_at"       timestamptz NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE INDEX "payout_ledger_allocations_payout_idx" ON "payout_ledger_allocations" ("payout_id");
--> statement-breakpoint
CREATE INDEX "ledger_payout_idx" ON "ledger_entries" ("payout_id") WHERE payout_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "payouts" DROP CONSTRAINT IF EXISTS "payouts_recipient_period_uq";
--> statement-breakpoint
ALTER TABLE "payment_transactions"
  ADD COLUMN "review_required_at" timestamptz,
  ADD COLUMN "review_reason" text;
--> statement-breakpoint
CREATE INDEX "payment_transactions_review_idx"
  ON "payment_transactions" ("review_required_at")
  WHERE review_required_at IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "webhook_events_processed"
  ADD COLUMN "status" text NOT NULL DEFAULT 'processed',
  ADD COLUMN "attempts" integer NOT NULL DEFAULT 1,
  ADD COLUMN "last_error" text,
  ADD COLUMN "updated_at" timestamptz NOT NULL DEFAULT NOW(),
  ADD CONSTRAINT "webhook_events_processed_status_chk"
    CHECK (status IN ('processing', 'processed', 'failed'));
--> statement-breakpoint
-- (a) allocate entries already paid by legacy windowed payouts.
INSERT INTO "payout_ledger_allocations" ("ledger_entry_id", "payout_id")
SELECT le.id, p.id
FROM "payouts" p
JOIN "ledger_entries" le
  ON le.account_ref = p.recipient_id
 AND (
      (p.recipient_type = 'dispensary' AND le.account_type IN ('dispensary', 'refund_reserve'))
   OR (p.recipient_type = 'driver' AND le.account_type = 'driver')
 )
 AND le.occurred_at >= (p.period_start::timestamp AT TIME ZONE 'America/Chicago')
 AND le.occurred_at <  (p.period_end::timestamp AT TIME ZONE 'America/Chicago')
WHERE p.period_start >= DATE '2000-01-01'
  AND p.status IN ('processing', 'completed')
ON CONFLICT ("ledger_entry_id") DO NOTHING;
--> statement-breakpoint
-- (b) cancel legacy no-bank pending windowed driver rows.
UPDATE "payouts"
SET status = 'canceled',
    failure_reason = 'superseded_by_unpaid_ledger_payouts'
WHERE recipient_type = 'driver'
  AND status = 'pending'
  AND aeropay_payout_ref IS NULL
  AND period_start >= DATE '2000-01-01';
--> statement-breakpoint
-- (c) driver-ledger debit for legacy instant cashouts.
INSERT INTO "ledger_entries"
  ("id", "payout_id", "account_type", "account_ref", "debit_cents", "credit_cents", "description", "occurred_at")
SELECT gen_random_uuid(), p.id, 'driver', p.recipient_id, p.net_cents, 0,
       'Driver cashout ' || p.id::text || ' (backfill 0031)', p.created_at
FROM "payouts" p
WHERE p.recipient_type = 'driver'
  AND p.period_start < DATE '2000-01-01'
  AND p.status IN ('pending', 'processing', 'completed')
  AND p.net_cents > 0;
--> statement-breakpoint
INSERT INTO "ledger_entries"
  ("id", "payout_id", "account_type", "account_ref", "debit_cents", "credit_cents", "description", "occurred_at")
SELECT gen_random_uuid(), p.id, 'aeropay_clearing', NULL, 0, p.net_cents,
       'Driver cashout ' || p.id::text || ' clearing (backfill 0031)', p.created_at
FROM "payouts" p
WHERE p.recipient_type = 'driver'
  AND p.period_start < DATE '2000-01-01'
  AND p.status IN ('pending', 'processing', 'completed')
  AND p.net_cents > 0;
