-- Rollback for 0029_order_transition_outbox.
-- Offers expired by the forward migration's duplicate cleanup stay expired:
-- re-opening them would recreate the double-offer the index prevents.
DROP INDEX IF EXISTS "dispatch_offers_one_live_per_order_uq";
--> statement-breakpoint
DROP INDEX IF EXISTS "orders_asap_ready_idx";
--> statement-breakpoint
DROP TABLE IF EXISTS "order_inventory_restorations";
--> statement-breakpoint
DROP TABLE IF EXISTS "order_transition_outbox";
