-- Rollback for 0024_order_disputes.
-- Drop the table first (its FK to refunds/orders/users and its indexes go with
-- it), then the enum types it depended on. No data restoration needed — a
-- missing dispute row simply means the order was never disputed.
DROP TABLE IF EXISTS "order_disputes";
--> statement-breakpoint
DROP TYPE IF EXISTS "dispute_status";
--> statement-breakpoint
DROP TYPE IF EXISTS "dispute_category";
