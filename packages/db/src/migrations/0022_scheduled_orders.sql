-- ============================================================================
-- DankDash — 0022_scheduled_orders
--
-- "Schedule for later" (DoorDash-style future-dated delivery).
--
-- Adds `orders.scheduled_for` — a nullable target instant for delivery.
-- NULL means ASAP (the default, and every historical row). When set,
-- checkout has already re-run the compliance evaluation against this
-- instant (so the MN legal sale window per Minn. Stat. § 342.27 AND the
-- dispensary's declared open hours both hold at the scheduled time) and
-- snapshotted the result onto `compliance_check_payload`.
--
-- The order still flows through the normal state machine. Only the single
-- automatic hop `ready_for_pickup → awaiting_driver` is deferred: the
-- scheduled-release worker fires `DISPATCH_QUEUE` once
-- `now >= scheduled_for - SCHEDULED_DISPATCH_LEAD`, and the auto-dispatch
-- listener skips the immediate hop while a scheduled order is not yet due.
--
-- `orders_scheduled_release_idx` is the partial index that worker's due-scan
-- rides — restricted to future-dated orders parked in `ready_for_pickup`,
-- so it stays tiny regardless of total order volume.
--
-- Migration numbering: main is at 0020 (0017 driver payouts, 0020 promos
-- already merged; 0021 is a gap left by an in-flight branch). This claims
-- 0022; renumber on merge if a lower free index is available at that time.
-- Additive and online — `ADD COLUMN` of a nullable column takes no table
-- rewrite, and the index build below is the only lock-sensitive statement.
-- ============================================================================

ALTER TABLE "orders" ADD COLUMN "scheduled_for" timestamptz;
--> statement-breakpoint
CREATE INDEX "orders_scheduled_release_idx" ON "orders" ("scheduled_for")
  WHERE "scheduled_for" IS NOT NULL AND "status" = 'ready_for_pickup';
