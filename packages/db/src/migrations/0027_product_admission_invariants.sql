-- ============================================================================
-- DankDash — 0027_product_admission_invariants
--
-- Audit H-1 (2026-12-02): the per-transaction caps (Minn. Stat. § 342.27,
-- subd. (c)) sum stored per-unit values, so a capped product whose counted
-- quantity is zero escapes its cap: 9,999 units of a 0 g flower SKU sum to
-- 0 g. These constraints mirror `productPotencyViolations` in
-- @dankdash/compliance (packages/compliance/src/product-potency.ts), which
-- the API's catalog admission and the engine's product-provenance rule both
-- run. The DB is the backstop for any writer that skips the API.
--
--   • products_capped_weight_positive — flower, preroll, infused_preroll,
--     vape and concentrate count toward a gram cap and must weigh > 0 g.
--   • products_capped_thc_positive — edible, tincture and beverage count
--     toward the mg-THC cap and must carry > 0 mg THC per unit.
--   • products_beverage_unit_thc_consistent — a beverage must carry both
--     thc_mg_per_serving and serving_count, and thc_mg_per_unit must equal
--     their product (the edible cap sums thc_mg_per_unit).
--
-- All three are added NOT VALID: they bind every INSERT and UPDATE from now
-- on, but rows written before this migration are not checked, because
-- existing catalog data might violate them and we never delete or rewrite
-- product data in a migration. Run
--   SELECT id, product_type FROM products WHERE NOT (<predicate>);
-- per constraint, fix the rows by hand, then `ALTER TABLE products VALIDATE
-- CONSTRAINT <name>`. Until then the compliance engine fails any cart that
-- contains such a row closed (product_provenance).
--
-- product_type lock after first sale: changing a sold product's type (e.g.
-- flower → exempt topical) would let the same Metrc package sell outside its
-- cap. Two triggers enforce it:
--
--   • products_type_locked_after_sale — UPDATE OF product_type on a product
--     any order_items row references (via dispensary_listings) is rejected.
--     It first takes FOR SHARE locks on the product's listings so it
--     serializes against an in-flight checkout, which holds those listings
--     FOR UPDATE while it inserts order_items.
--   • dispensary_listings_type_locked_after_sale — repointing a listing that
--     has order_items onto a product of a different type is rejected (the
--     vendor copy-on-write fork repoints listings, so this closes the fork
--     path too).
--
-- `dankdash_product_has_sales(uuid)` is the same lookup exposed for the API,
-- which checks it before a patch so the caller gets a typed 409 instead of
-- the trigger's 23514.
--
-- The functions are SECURITY DEFINER with a pinned search_path so the
-- order_items / dispensary_listings lookups see every tenant's rows when RLS
-- is enforced for the app role: the lock is global, not per-tenant.
-- Both raise SQLSTATE 23514 (check_violation) with the trigger's name as the
-- constraint name, like a CHECK would.
-- ============================================================================

ALTER TABLE "products"
  ADD CONSTRAINT "products_capped_weight_positive" CHECK (
    "product_type" NOT IN ('flower', 'preroll', 'infused_preroll', 'vape', 'concentrate')
    OR "weight_grams_per_unit" > 0
  ) NOT VALID;
--> statement-breakpoint
ALTER TABLE "products"
  ADD CONSTRAINT "products_capped_thc_positive" CHECK (
    "product_type" NOT IN ('edible', 'tincture', 'beverage')
    OR "thc_mg_per_unit" > 0
  ) NOT VALID;
--> statement-breakpoint
ALTER TABLE "products"
  ADD CONSTRAINT "products_beverage_unit_thc_consistent" CHECK (
    "product_type" <> 'beverage'
    OR (
      "thc_mg_per_serving" IS NOT NULL
      AND "serving_count" IS NOT NULL
      AND "thc_mg_per_unit" = "thc_mg_per_serving" * "serving_count"
    )
  ) NOT VALID;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "dankdash_product_has_sales"(p_product_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM order_items oi
    JOIN dispensary_listings dl ON dl.id = oi.listing_id
    WHERE dl.product_id = p_product_id
  );
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "dankdash_products_type_locked_after_sale"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM dispensary_listings WHERE product_id = OLD.id FOR SHARE;
  IF dankdash_product_has_sales(OLD.id) THEN
    RAISE EXCEPTION 'product % has been sold; product_type cannot change from % to %',
      OLD.id, OLD.product_type, NEW.product_type
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'products_type_locked_after_sale',
            TABLE = 'products';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "products_type_locked_after_sale"
  BEFORE UPDATE OF "product_type" ON "products"
  FOR EACH ROW
  WHEN (OLD."product_type" IS DISTINCT FROM NEW."product_type")
  EXECUTE FUNCTION "dankdash_products_type_locked_after_sale"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "dankdash_listings_type_locked_after_sale"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  old_type product_type;
  new_type product_type;
BEGIN
  SELECT p.product_type INTO old_type FROM products p WHERE p.id = OLD.product_id;
  SELECT p.product_type INTO new_type FROM products p WHERE p.id = NEW.product_id;
  IF old_type IS DISTINCT FROM new_type
     AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.listing_id = OLD.id) THEN
    RAISE EXCEPTION 'listing % has been sold; cannot repoint it from a % product to a % product',
      OLD.id, old_type, new_type
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'dispensary_listings_type_locked_after_sale',
            TABLE = 'dispensary_listings';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "dispensary_listings_type_locked_after_sale"
  BEFORE UPDATE OF "product_id" ON "dispensary_listings"
  FOR EACH ROW
  WHEN (OLD."product_id" IS DISTINCT FROM NEW."product_id")
  EXECUTE FUNCTION "dankdash_listings_type_locked_after_sale"();
