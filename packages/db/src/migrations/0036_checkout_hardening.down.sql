-- Rollback for 0036_checkout_hardening.
-- Drops the cart line cap and the checkout idempotency-key table. The table is
-- request-retry bookkeeping only; dropping it loses no order or money data.
-- `order_inventory_restorations` is deliberately NOT dropped: 0029 and 0030
-- create and rely on the same ledger, and dropping it would re-arm a second
-- restock for every order already restored (see the remediation contracts,
-- "Inventory restoration ledger").
ALTER TABLE "cart_items" DROP CONSTRAINT IF EXISTS "cart_items_qty_max";
--> statement-breakpoint
DROP TABLE IF EXISTS "checkout_idempotency_keys";
