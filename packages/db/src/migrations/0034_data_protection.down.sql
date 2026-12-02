-- Rollback for 0034_data_protection.
--
-- Part 1 — drop every BEFORE TRUNCATE guard (parents and partitions) and the
-- helper functions. UPDATE/DELETE protection from 0000/0005 is untouched.
DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT t.tgname, t.tgrelid::regclass AS rel
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE p.proname = 'dankdash_block_truncate'
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', rec.tgname, rec.rel);
  END LOOP;
END;
$$;
--> statement-breakpoint
DROP FUNCTION IF EXISTS dankdash_protect_append_only_partitions();
--> statement-breakpoint
DROP FUNCTION IF EXISTS dankdash_attach_truncate_guard(regclass);
--> statement-breakpoint
DROP FUNCTION IF EXISTS dankdash_block_truncate();
