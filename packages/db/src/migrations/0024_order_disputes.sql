-- ============================================================================
-- DankDash — 0024_order_disputes
--
-- The consumer order-dispute / support loop. A customer reports a problem on
-- a delivered order (missing item, wrong item, quality, late, other) within a
-- 48h window; a vendor or admin later resolves it — either by issuing a refund
-- through the EXISTING refund flow (`resolved_refund`, with a link to the
-- refund row) or by recording a no-action decision (`resolved_no_action`,
-- note required).
--
-- Companion to the order machine's `disputed` state: the dispute row is
-- created in the same transaction that fires `DISPUTE_OPENED` (delivered →
-- disputed), and resolving it fires `DISPUTE_RESOLVED` (disputed → delivered,
-- preserving `delivered_at`). One dispute per order (`order_id` UNIQUE), so a
-- resolved order cannot spawn a second thread.
--
-- `dispensary_id` is denormalised off the order (an order never changes
-- dispensary) so the vendor "open disputes" queue is a single indexed scan.
--
-- Additive only: two new enum types + one new table. No existing object
-- changes, no backfill. Cutover risk = 0.
--
-- NOTE ON NUMBERING: main is at 0016; open PRs claim 0017/0020/0022. This is
-- filed as 0024 to avoid a filename collision. If those PRs merge first, the
-- journal `idx`/`when` here must be bumped to stay contiguous on rebase.
-- ============================================================================

CREATE TYPE "dispute_category" AS ENUM ('missing_item', 'wrong_item', 'quality', 'late', 'other');
--> statement-breakpoint
CREATE TYPE "dispute_status" AS ENUM ('open', 'resolved_refund', 'resolved_no_action', 'withdrawn');
--> statement-breakpoint
CREATE TABLE "order_disputes" (
  "id"                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id"              uuid NOT NULL UNIQUE REFERENCES "orders"("id") ON DELETE RESTRICT,
  "dispensary_id"         uuid NOT NULL REFERENCES "dispensaries"("id") ON DELETE RESTRICT,
  "opened_by_user_id"     uuid NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "category"              "dispute_category" NOT NULL,
  "description"           text NOT NULL,
  "status"                "dispute_status" NOT NULL DEFAULT 'open',
  "resolution_note"       text,
  "resolution_refund_id"  uuid REFERENCES "refunds"("id") ON DELETE SET NULL,
  "resolved_by_user_id"   uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "resolved_at"           timestamptz,
  "created_at"            timestamptz NOT NULL DEFAULT NOW(),
  "updated_at"            timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT "order_disputes_description_len" CHECK (char_length("description") BETWEEN 1 AND 2000)
);
--> statement-breakpoint
CREATE INDEX "order_disputes_dispensary_status_idx"
  ON "order_disputes" ("dispensary_id", "status", "created_at");
