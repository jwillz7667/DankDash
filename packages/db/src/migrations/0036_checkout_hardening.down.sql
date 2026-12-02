-- Rollback for 0036_checkout_hardening.
-- Drops the cart line cap and the checkout idempotency-key table. The table is
-- request-retry bookkeeping only; dropping it loses no order or money data.
ALTER TABLE "cart_items" DROP CONSTRAINT IF EXISTS "cart_items_qty_max";
--> statement-breakpoint
DROP TABLE IF EXISTS "checkout_idempotency_keys";
