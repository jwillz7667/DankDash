-- Rollback for 0028_catalog_governance.
--
-- Restoring the table-wide UNIQUE (dispensary_id, sku) FAILS if a deleted
-- listing and a newer active listing share a SKU. That is deliberate: no data
-- is deleted to make the rollback pass. Rename the inactive duplicates' SKUs
-- first if a rollback is required.
DROP INDEX IF EXISTS "dispensary_listings_disp_sku_active_uq";
--> statement-breakpoint
ALTER TABLE "dispensary_listings"
  ADD CONSTRAINT "dispensary_listings_disp_sku_uq" UNIQUE ("dispensary_id", "sku");
--> statement-breakpoint
DROP INDEX IF EXISTS "products_source_idx";
--> statement-breakpoint
ALTER TABLE "products" DROP CONSTRAINT IF EXISTS "products_fork_owner_ck";
--> statement-breakpoint
ALTER TABLE "products" DROP COLUMN IF EXISTS "source_product_id";
