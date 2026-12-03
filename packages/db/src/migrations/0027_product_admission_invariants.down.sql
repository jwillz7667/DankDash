-- Rollback for 0027_product_admission_invariants.
-- Drops the product_type-after-sale triggers and the three product admission
-- CHECK constraints. No data was changed by the forward migration, so there
-- is nothing to restore.
DROP TRIGGER IF EXISTS "dispensary_listings_type_locked_after_sale" ON "dispensary_listings";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "dankdash_listings_type_locked_after_sale"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "products_type_locked_after_sale" ON "products";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "dankdash_products_type_locked_after_sale"();
--> statement-breakpoint
DROP FUNCTION IF EXISTS "dankdash_product_has_sales"(uuid);
--> statement-breakpoint
DROP INDEX IF EXISTS "order_items_snapshot_product_id_idx";
--> statement-breakpoint
ALTER TABLE "products" DROP CONSTRAINT IF EXISTS "products_beverage_unit_thc_consistent";
--> statement-breakpoint
ALTER TABLE "products" DROP CONSTRAINT IF EXISTS "products_capped_thc_positive";
--> statement-breakpoint
ALTER TABLE "products" DROP CONSTRAINT IF EXISTS "products_capped_weight_positive";
