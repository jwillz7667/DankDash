-- Rollback 0022_scheduled_orders.
DROP INDEX IF EXISTS "orders_scheduled_release_idx";
--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN IF EXISTS "scheduled_for";
