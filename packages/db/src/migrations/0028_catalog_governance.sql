-- ============================================================================
-- DankDash — 0028_catalog_governance (audit 2026-12-02: L-11, L-14)
--
-- 1. Copy-on-write fork lineage (L-11).
--    `products.source_product_id` records the shared catalog product a
--    vendor-owned fork was copied from. Admin governance on the source
--    (takedown, potency corrections, new COAs) reaches every fork through
--    this column. ON DELETE RESTRICT: catalog rows are tombstoned, never
--    dropped, so a fork can never lose its lineage.
--
--    Forks created before this migration carry no lineage marker and cannot
--    be identified reliably (a fork is an ordinary vendor-owned row), so the
--    column stays NULL for them rather than being guessed at. They remain
--    under per-row admin control through PATCH /v1/admin/products/:id and are
--    discoverable through GET /v1/admin/products?ownership=vendor.
--
--    `products_fork_owner_ck`: only a vendor-owned row can be a fork. The
--    column is new, so no existing row can violate it.
--
-- 2. Deleted listings release their SKU (L-14).
--    Deleting a listing flips `is_active` off (orders FK the row, so it is
--    never hard-deleted). The old table-wide UNIQUE (dispensary_id, sku) kept
--    the SKU claimed forever. It is replaced by a partial unique index over
--    active rows only, which is also the race-safe guard for concurrent
--    creates (the API maps its 23505 to 409 LISTING_SKU_TAKEN).
-- ============================================================================

ALTER TABLE "products"
  ADD COLUMN "source_product_id" uuid REFERENCES "products" ("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "products"
  ADD CONSTRAINT "products_fork_owner_ck"
  CHECK ("source_product_id" IS NULL OR "created_by_dispensary_id" IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "products_source_idx"
  ON "products" ("source_product_id")
  WHERE "source_product_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "dispensary_listings" DROP CONSTRAINT "dispensary_listings_disp_sku_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX "dispensary_listings_disp_sku_active_uq"
  ON "dispensary_listings" ("dispensary_id", "sku")
  WHERE "is_active";
