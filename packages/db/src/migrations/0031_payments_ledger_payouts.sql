-- ============================================================================
-- DankDash — 0031_payments_ledger_payouts
--
-- Payments remediation for the 2026-12-02 red-team audit (C-2, H-11, H-14,
-- M-3, M-9, M-26, H-10). Six changes:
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
-- 5. refunds.automatic / refunds.finalize_attempted_at (H-10). A provider
--    timeout or 5xx during a refund no longer marks the refund `failed` (the
--    refund may have executed upstream); it stays `pending` and is retried
--    under the same `refund:<id>` idempotency key. `finalize_attempted_at`
--    records that a finalize was authorized and reached the provider call, so
--    the sweeper may retry it; `automatic` marks the failed-order reversal's
--    own refunds, which the sweeper reuses instead of creating new ones. At
--    most one automatic refund per order may be open at a time.
--
-- 6. payouts.dispatch_bank_account_ref (M-26). The bank account a payout was
--    first dispatched to. A retry under the same `payout:<id>` key reuses it,
--    so a recipient who re-links a bank between attempts cannot turn the
--    retry into an idempotency conflict.
--
-- Backfill (C-2, H-14, M-26). Legacy windowed payouts are those with
-- period_start on or after 2000-01-01; legacy instant cashouts used an epoch
-- shim and have period_start before it.
--   a. Legacy windowed 'pending' rows (dispensary or driver) whose recipient
--      has no bank on file today were never dispatched (the old job could not
--      dispatch without one). They are canceled with reason
--      'superseded_by_unpaid_ledger_payouts'; their entries stay unpaid and are
--      paid by the first run after the recipient links a bank.
--   b. Every other legacy windowed 'pending' row may have reached Aeropay (the
--      old job crashed between insert and dispatch, or between dispatch and
--      the status write). It is kept, pinned to the recipient's current bank,
--      and its window's entries are allocated to it in (c), so only the
--      stale-pending sweep pays them, under the same `payout:<id>` key; the
--      nightly job never pays them a second time.
--   c. Ledger entries in the window of a legacy windowed payout that is
--      'pending' (after a), 'processing' or 'completed' are allocated to it.
--      Entries in windows whose payout failed, was canceled or skipped (net
--      <= 0), or never existed stay unpaid and are paid by the next run; they
--      were never paid out.
--   d. Legacy instant cashouts that are pending / processing / completed get
--      the driver-ledger debit they never wrote, tagged with the payout id, so
--      the driver ledger is the single source of truth for what a driver is
--      still owed.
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
ALTER TABLE "refunds"
  ADD COLUMN "automatic" boolean NOT NULL DEFAULT false,
  ADD COLUMN "finalize_attempted_at" timestamptz;
--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_one_open_automatic_uq"
  ON "refunds" ("order_id")
  WHERE automatic AND status = 'pending';
--> statement-breakpoint
CREATE INDEX "refunds_pending_retry_idx"
  ON "refunds" ("created_at", "id")
  WHERE status = 'pending';
--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "dispatch_bank_account_ref" text;
--> statement-breakpoint
-- (a) cancel legacy windowed pending rows that could never have been dispatched.
UPDATE "payouts" p
SET status = 'canceled',
    failure_reason = 'superseded_by_unpaid_ledger_payouts',
    updated_at = NOW()
WHERE p.status = 'pending'
  AND p.aeropay_payout_ref IS NULL
  AND p.period_start >= DATE '2000-01-01'
  AND (
       (p.recipient_type = 'dispensary' AND NOT EXISTS (
          SELECT 1 FROM "dispensaries" d
          WHERE d.id = p.recipient_id AND d.aeropay_account_ref IS NOT NULL))
    OR (p.recipient_type = 'driver' AND NOT EXISTS (
          SELECT 1 FROM "drivers" dr
          WHERE dr.user_id = p.recipient_id AND dr.aeropay_account_ref IS NOT NULL))
  );
--> statement-breakpoint
-- (b) pin the remaining legacy pending rows to the bank the old job would have used.
UPDATE "payouts" p
SET dispatch_bank_account_ref = COALESCE(
      (SELECT d.aeropay_account_ref FROM "dispensaries" d
        WHERE p.recipient_type = 'dispensary' AND d.id = p.recipient_id),
      (SELECT dr.aeropay_account_ref FROM "drivers" dr
        WHERE p.recipient_type = 'driver' AND dr.user_id = p.recipient_id))
WHERE p.status = 'pending'
  AND p.period_start >= DATE '2000-01-01'
  AND p.dispatch_bank_account_ref IS NULL;
--> statement-breakpoint
-- (c) allocate entries in the windows of legacy payouts that paid or may pay them.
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
  AND p.status IN ('pending', 'processing', 'completed')
ON CONFLICT ("ledger_entry_id") DO NOTHING;
--> statement-breakpoint
-- (d) driver-ledger debit for legacy instant cashouts.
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
