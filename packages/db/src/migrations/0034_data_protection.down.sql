-- Rollback for 0034_data_protection.
--
-- Part 2 (reverse order) — drop the sealed columns. Refuses while any row
-- holds a sealed value whose plaintext column has already been NULLed:
-- dropping it would destroy the only copy. Run
--   pnpm --filter @dankdash/db encrypt-restricted --restore-plaintext
-- first (decrypts back into the legacy columns), then roll back.
DO $$
DECLARE
  stranded bigint;
BEGIN
  SELECT
      (SELECT count(*) FROM "users" WHERE "date_of_birth_enc" IS NOT NULL AND "date_of_birth" IS NULL)
    + (SELECT count(*) FROM "payment_methods"
        WHERE ("aeropay_payment_method_ref_enc" IS NOT NULL AND "aeropay_payment_method_ref" IS NULL)
           OR ("bank_name_enc" IS NOT NULL AND "bank_name" IS NULL))
    + (SELECT count(*) FROM "dispensaries" WHERE "aeropay_account_ref_enc" IS NOT NULL AND "aeropay_account_ref" IS NULL)
    + (SELECT count(*) FROM "drivers" WHERE "aeropay_account_ref_enc" IS NOT NULL AND "aeropay_account_ref" IS NULL)
    + (SELECT count(*) FROM "age_verifications" WHERE "document_dob_value_enc" IS NOT NULL AND "document_dob_value" IS NULL)
  INTO stranded;
  IF stranded > 0 THEN
    RAISE EXCEPTION '0034 rollback would destroy % sealed Restricted value(s); run encrypt-restricted --restore-plaintext first', stranded;
  END IF;
END;
$$;
--> statement-breakpoint
COMMENT ON COLUMN "users"."date_of_birth" IS NULL;
--> statement-breakpoint
COMMENT ON COLUMN "payment_methods"."aeropay_payment_method_ref" IS NULL;
--> statement-breakpoint
COMMENT ON COLUMN "payment_methods"."bank_name" IS NULL;
--> statement-breakpoint
COMMENT ON COLUMN "dispensaries"."aeropay_account_ref" IS NULL;
--> statement-breakpoint
COMMENT ON COLUMN "drivers"."aeropay_account_ref" IS NULL;
--> statement-breakpoint
COMMENT ON COLUMN "age_verifications"."document_dob_value" IS NULL;
--> statement-breakpoint
ALTER TABLE "age_verifications" DROP COLUMN IF EXISTS "document_dob_value_enc";
--> statement-breakpoint
ALTER TABLE "drivers" DROP COLUMN IF EXISTS "aeropay_account_ref_enc";
--> statement-breakpoint
ALTER TABLE "dispensaries" DROP COLUMN IF EXISTS "aeropay_account_ref_enc";
--> statement-breakpoint
DROP INDEX IF EXISTS "payment_methods_aeropay_ref_hash_idx";
--> statement-breakpoint
ALTER TABLE "payment_methods" DROP COLUMN IF EXISTS "bank_name_enc";
--> statement-breakpoint
ALTER TABLE "payment_methods" DROP COLUMN IF EXISTS "aeropay_payment_method_ref_hash";
--> statement-breakpoint
ALTER TABLE "payment_methods" DROP COLUMN IF EXISTS "aeropay_payment_method_ref_enc";
--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN IF EXISTS "date_of_birth_enc";
--> statement-breakpoint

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
