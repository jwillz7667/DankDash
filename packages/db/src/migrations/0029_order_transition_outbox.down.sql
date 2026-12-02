-- Rollback for 0029_order_transition_outbox.
-- Offers expired by the forward migration's duplicate cleanup stay expired:
-- re-opening them would recreate the double-offer the index prevents.
--
-- `order_inventory_restorations` is deliberately NOT dropped. It is the
-- shared one-shot restock ledger (0029 and 0030_driver_lifecycle both
-- create it with IF NOT EXISTS), so 0030's restore path may still be using
-- it, and dropping it would re-arm a second restock for every order already
-- restored. It is additive and harmless when unused; a later re-apply of
-- 0029 picks it up as-is. This mirrors 0030's own down migration.
DROP INDEX IF EXISTS "dispatch_offers_one_live_per_order_uq";
--> statement-breakpoint
DROP INDEX IF EXISTS "orders_asap_ready_idx";
--> statement-breakpoint
DROP TABLE IF EXISTS "order_transition_outbox";
