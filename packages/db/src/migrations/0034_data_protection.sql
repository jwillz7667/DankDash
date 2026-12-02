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
-- `dankdash_protect_append_only_partitions()` is exposed for
-- `PartitionsRepository.rolloverMonthlyPartitions()` to call after each
-- rollover so newly created months are covered too.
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
