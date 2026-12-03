-- ============================================================================
-- DankDash — 0034_data_protection (work package: data-protection)
--
-- Part 1 — Append-only tables reject TRUNCATE (audit L-2).
--
-- `dankdash_block_mutation` (0000/0005) is a BEFORE UPDATE OR DELETE row
-- trigger. TRUNCATE fires neither, so one stray `TRUNCATE order_events` (the
-- seed did exactly this, and refused only NODE_ENV=production — staging would
-- have been wiped) erased the regulatory audit trail. This adds a statement
-- level BEFORE TRUNCATE trigger on every append-only table.
--
-- Partitions: a TRUNCATE of the partitioned parent fires the parent's
-- trigger, but TRUNCATE of a child partition does NOT. So the trigger is also
-- attached to every existing child of an append-only parent, and
-- `dankdash_rollover_monthly_partitions()` (0009) is redefined here to call
-- `dankdash_protect_append_only_partitions()` after it creates partitions, so
-- every month it creates is guarded however the rollover is invoked (the
-- worker cron, a runbook `SELECT`, psql). A partition created by hand with
-- `CREATE TABLE ... PARTITION OF` is not covered until the next rollover;
-- call `SELECT dankdash_protect_append_only_partitions();` after doing so.
--
-- Escape hatch: a transaction that runs
--   SELECT set_config('dankdash.allow_append_only_truncate', 'on', true);
-- may TRUNCATE. It is transaction-local (is_local = true), deliberate, and
-- greppable. Only the dev/test seed and the integration-test harnesses use
-- it; the seed CLI refuses to run outside NODE_ENV=development|test without
-- DANKDASH_ALLOW_SEED=1. The trigger is an accident guard, not an access
-- control: a role that owns the table can always DROP TRIGGER.
--
-- UPDATE / DELETE stay unconditionally blocked; the escape hatch covers
-- TRUNCATE only.
-- ============================================================================

CREATE OR REPLACE FUNCTION dankdash_block_truncate()
RETURNS TRIGGER AS $$
BEGIN
  IF current_setting('dankdash.allow_append_only_truncate', true) = 'on' THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'table % is append-only; TRUNCATE is not permitted', TG_TABLE_NAME
    USING HINT = 'Seed/test harnesses must opt in with set_config(''dankdash.allow_append_only_truncate'', ''on'', true).';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

-- Attach the TRUNCATE guard to one table if it is not already attached.
CREATE OR REPLACE FUNCTION dankdash_attach_truncate_guard(target regclass)
RETURNS void AS $$
DECLARE
  trigger_name text := left(replace(target::text, '"', '') || '_no_truncate', 63);
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = target AND tgname = trigger_name
  ) THEN
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION dankdash_block_truncate()',
      trigger_name, target
    );
  END IF;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

-- Single source of truth for which tables are append-only. Idempotent: safe
-- to call after every partition rollover.
CREATE OR REPLACE FUNCTION dankdash_protect_append_only_partitions()
RETURNS void AS $$
DECLARE
  parent_name text;
  child regclass;
BEGIN
  FOREACH parent_name IN ARRAY ARRAY['order_events', 'order_status_history', 'audit_log', 'ledger_entries'] LOOP
    IF to_regclass(parent_name) IS NULL THEN
      CONTINUE;
    END IF;
    PERFORM dankdash_attach_truncate_guard(to_regclass(parent_name));
    FOR child IN
      SELECT inhrelid::regclass FROM pg_inherits WHERE inhparent = to_regclass(parent_name)
    LOOP
      PERFORM dankdash_attach_truncate_guard(child);
    END LOOP;
  END LOOP;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

SELECT dankdash_protect_append_only_partitions();
--> statement-breakpoint

-- 0009's body unchanged, plus the guard call at the end. The down migration
-- restores the 0009 definition.
CREATE OR REPLACE FUNCTION dankdash_rollover_monthly_partitions()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  month_offset int;
  target_date  date;
  target_year  int;
  target_month int;
BEGIN
  -- Current month (self-heal) through three months ahead. driver_location_history
  -- is intentionally absent: it is week-partitioned and owned by the weekly job.
  FOR month_offset IN 0..3 LOOP
    target_date  := (date_trunc('month', NOW()) + (month_offset || ' months')::interval)::date;
    target_year  := EXTRACT(YEAR  FROM target_date)::int;
    target_month := EXTRACT(MONTH FROM target_date)::int;

    PERFORM dankdash_create_month_partition('order_events',         target_year, target_month);
    PERFORM dankdash_create_month_partition('order_status_history', target_year, target_month);
    PERFORM dankdash_create_month_partition('notifications',        target_year, target_month);
    PERFORM dankdash_create_month_partition('audit_log',            target_year, target_month);
  END LOOP;

  -- A TRUNCATE of a child partition does not fire the parent's guard, so
  -- attach it to every partition just created (idempotent).
  PERFORM dankdash_protect_append_only_partitions();
END;
$$;
--> statement-breakpoint

-- ============================================================================
-- Part 2 — Envelope-encrypted Restricted columns (audit M-17, spec §8.1).
--
-- Spec §8.1 classifies DOB and bank references as Restricted and requires
-- column-level envelope encryption; docs/spec/schema.sql (and 0000) declared
-- them as plaintext, contradicting §8.1. §8.1 wins (see the note in
-- docs/spec/schema.sql). Each Restricted column gets a sealed `_enc bytea`
-- sibling written by the repository layer (packages/db/src/column-protection.ts)
-- with a per-column AAD context registered in ENCRYPTION_CONTEXT.
--
-- This migration is additive only. It does NOT drop or rewrite the plaintext
-- columns: ciphertext can only be produced in the app (the master key never
-- reaches Postgres). Rollout:
--   1. deploy this migration + the repository change (new writes are sealed
--      and clear the plaintext column);
--   2. run `pnpm --filter @dankdash/db encrypt-restricted` (idempotent,
--      batched) to seal existing rows and NULL their plaintext;
--   3. once it reports zero remaining rows, a follow-up migration drops the
--      plaintext columns (docs/runbooks/restricted-column-encryption.md).
-- ============================================================================

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "date_of_birth_enc" bytea;
--> statement-breakpoint
ALTER TABLE "payment_methods" ADD COLUMN IF NOT EXISTS "aeropay_payment_method_ref_enc" bytea;
--> statement-breakpoint
-- HMAC-SHA256 blind index (pepper = DOCUMENT_HASH_PEPPER_BASE64) so the
-- bank_account webhook can still find a payment method by Aeropay ref.
ALTER TABLE "payment_methods" ADD COLUMN IF NOT EXISTS "aeropay_payment_method_ref_hash" bytea;
--> statement-breakpoint
ALTER TABLE "payment_methods" ADD COLUMN IF NOT EXISTS "bank_name_enc" bytea;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_methods_aeropay_ref_hash_idx"
  ON "payment_methods" ("aeropay_payment_method_ref_hash")
  WHERE "aeropay_payment_method_ref_hash" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "dispensaries" ADD COLUMN IF NOT EXISTS "aeropay_account_ref_enc" bytea;
--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "aeropay_account_ref_enc" bytea;
--> statement-breakpoint
ALTER TABLE "age_verifications" ADD COLUMN IF NOT EXISTS "document_dob_value_enc" bytea;
--> statement-breakpoint
COMMENT ON COLUMN "users"."date_of_birth" IS
  'DEPRECATED plaintext (Restricted). Superseded by date_of_birth_enc; NULLed by the repository on write and by the encrypt-restricted backfill. Dropped in a follow-up migration.';
--> statement-breakpoint
COMMENT ON COLUMN "payment_methods"."aeropay_payment_method_ref" IS
  'DEPRECATED plaintext (Restricted). Superseded by aeropay_payment_method_ref_enc + _hash.';
--> statement-breakpoint
COMMENT ON COLUMN "payment_methods"."bank_name" IS
  'DEPRECATED plaintext (Restricted). Superseded by bank_name_enc.';
--> statement-breakpoint
COMMENT ON COLUMN "dispensaries"."aeropay_account_ref" IS
  'DEPRECATED plaintext (Restricted). Superseded by aeropay_account_ref_enc.';
--> statement-breakpoint
COMMENT ON COLUMN "drivers"."aeropay_account_ref" IS
  'DEPRECATED plaintext (Restricted). Superseded by aeropay_account_ref_enc.';
--> statement-breakpoint
COMMENT ON COLUMN "age_verifications"."document_dob_value" IS
  'DEPRECATED plaintext (Restricted). Superseded by document_dob_value_enc.';
