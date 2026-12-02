-- ============================================================================
-- DankDash — 0029_order_transition_outbox
--
-- Order-events remediation (audit 2026-12-02: M-13, M-14, M-16, L-19).
--
-- 1. `order_transition_outbox` (M-14). `OrdersRepository.applyTransition`
--    writes one row here in the same transaction as the status UPDATE and
--    the `order_events` / `order_status_history` inserts, for EVERY
--    transition — HTTP and worker-originated alike. The row id is the
--    `order_events.id` of the transition (the `eventId` carried on
--    `OrderTransitionedEvent`). The API emits the event right after commit
--    and stamps `dispatched_at`; a drain loop in the API emits whatever is
--    still undispatched once `next_attempt_at` passes (API crash between
--    commit and emit, or a worker transition that has no in-process bus).
--    Listeners are idempotent per (order_id, to_status, id).
--
--    No FK to `order_events`: that table is partitioned with PK
--    (id, occurred_at), so a single-column FK is impossible. The FK to
--    `orders` cascades because the outbox is derived delivery state, not
--    audit; the audit rows live in the append-only tables.
--
-- 2. `order_inventory_restorations` (M-13). One row per order whose stock
--    went back on the shelf. applyTransition inserts it (ON CONFLICT DO
--    NOTHING) in the same tx that moves an order into canceled / rejected /
--    dispatch_failed / returned_to_store / payment_failed, and adds each
--    order_items quantity back to its listing only when the insert actually
--    produced a row. The primary key makes the restore one-shot even if a
--    future edge re-enters one of those states. A side table rather than a
--    column on `orders` keeps the hot orders row (and every Order fixture)
--    unchanged.
--
--    The ledger is shared with the driver-lifecycle package: 0030 creates
--    the identical table with IF NOT EXISTS for its explicit restore on
--    DRIVER_RETURNED / STORE_CANCEL. Whichever of 0029 / 0030 a database
--    applies first owns it, so this statement is IF NOT EXISTS as well
--    (a database that applied 0030 first must still migrate). See the
--    "Inventory restoration ledger" section of
--    docs/audits/2026-12-02-remediation-contracts.md.
--
-- 3. ASAP ready_for_pickup sweep index (M-16). The scheduled-release tick
--    now also re-queues ASAP orders (scheduled_for IS NULL) stuck in
--    ready_for_pickup past a grace period; this partial index is exactly
--    that predicate.
--
-- 4. One live offer per order (L-19). A unique partial index on
--    dispatch_offers(order_id) WHERE status = 'offered'. Existing duplicate
--    live offers (possible before this index, from overlapping ticks) are
--    resolved first by expiring all but the newest per order. Nothing is
--    deleted; the superseded rows keep their audit trail with status
--    'expired', the same value the accept path uses for superseded siblings.
-- ============================================================================

CREATE TABLE "order_transition_outbox" (
  "id" uuid PRIMARY KEY NOT NULL,
  "order_id" uuid NOT NULL REFERENCES "orders" ("id") ON DELETE CASCADE,
  "event_type" text NOT NULL,
  "from_status" "order_status" NOT NULL,
  "to_status" "order_status" NOT NULL,
  "actor_user_id" uuid,
  "actor_role" text,
  "actor_dispensary_id" uuid,
  "reason" text,
  "occurred_at" timestamptz NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "next_attempt_at" timestamptz DEFAULT now() NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "dispatched_at" timestamptz,
  CONSTRAINT "order_transition_outbox_attempts_nonneg" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE INDEX "order_transition_outbox_pending_idx"
  ON "order_transition_outbox" ("next_attempt_at")
  WHERE "dispatched_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "order_transition_outbox_order_idx"
  ON "order_transition_outbox" ("order_id");
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "order_transition_outbox" TO app_vendor;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "order_inventory_restorations" (
  "order_id" uuid PRIMARY KEY NOT NULL REFERENCES "orders" ("id") ON DELETE CASCADE,
  "event_id" uuid NOT NULL,
  "to_status" "order_status" NOT NULL,
  "restored_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
GRANT SELECT, INSERT ON "order_inventory_restorations" TO app_vendor;
--> statement-breakpoint
CREATE INDEX "orders_asap_ready_idx"
  ON "orders" ("status_changed_at")
  WHERE "scheduled_for" IS NULL AND "status" = 'ready_for_pickup';
--> statement-breakpoint
UPDATE "dispatch_offers" AS d
SET "status" = 'expired',
    "responded_at" = COALESCE(d."responded_at", now()),
    "decline_reason" = COALESCE(d."decline_reason", 'superseded: duplicate live offer (0029)')
WHERE d."status" = 'offered'
  AND EXISTS (
    SELECT 1
    FROM "dispatch_offers" AS newer
    WHERE newer."order_id" = d."order_id"
      AND newer."status" = 'offered'
      AND (newer."offered_at", newer."id") > (d."offered_at", d."id")
  );
--> statement-breakpoint
CREATE UNIQUE INDEX "dispatch_offers_one_live_per_order_uq"
  ON "dispatch_offers" ("order_id")
  WHERE "status" = 'offered';
