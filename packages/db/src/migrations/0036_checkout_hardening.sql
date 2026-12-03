-- ============================================================================
-- DankDash — 0036_checkout_hardening
--
-- Checkout remediation from the 2026-12-02 red-team audit (work package
-- "checkout"):
--
--   * M-4  — `checkout_idempotency_keys` stores the client's
--            `Idempotency-Key` header per customer, pointing at the order the
--            first attempt created. Its primary key (user_id, idempotency_key)
--            makes a retried checkout resolve to that order, so the Aeropay
--            charge (now run after the order commits, keyed off the order id)
--            can never be issued for two orders from one logical checkout.
--            A separate table keeps the `orders` row shape unchanged.
--            `cart_id` records which cart the key checked out (no FK: the
--            cart is deleted by that checkout), so a key replayed against a
--            different cart is refused instead of silently returning the old
--            order.
--   * M-4  — `order_inventory_restorations`, the one-shot stock-restore
--            ledger shared with order-events (0029) and driver-lifecycle
--            (0030). A declined or unknown checkout charge moves the order to
--            `payment_failed` after phase 1 already decremented stock, and
--            checkout restores that stock in the same transaction through
--            this ledger (INSERT ... ON CONFLICT (order_id) DO NOTHING), so
--            it can never double up with 0029's in-transition restore.
--            Identical shape and IF NOT EXISTS, exactly as 0029 / 0030
--            declare it; whichever migration runs first owns the table.
--   * L-11 — `cart_items.quantity` gets an upper bound matching the API's
--            per-line maximum (9,999). The merge-on-add upsert clamps with
--            LEAST(), so this CHECK is the backstop against int4 overflow.
--
-- The cart_items CHECK is added NOT VALID: existing rows are not scanned (a
-- legacy line above the cap would otherwise block the deploy). New and updated
-- rows are checked immediately. Run
--   ALTER TABLE "cart_items" VALIDATE CONSTRAINT "cart_items_qty_max";
-- once the TTL sweeper has cleared old carts. Nothing is deleted here.
--
-- Additive only (new tables, one new constraint). No backfill.
-- ============================================================================

CREATE TABLE "checkout_idempotency_keys" (
  "user_id"         uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "idempotency_key" text NOT NULL,
  "order_id"        uuid NOT NULL REFERENCES "orders"("id") ON DELETE CASCADE,
  "cart_id"         uuid NOT NULL,
  "created_at"      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "checkout_idempotency_keys_pkey" PRIMARY KEY ("user_id", "idempotency_key"),
  CONSTRAINT "checkout_idempotency_keys_order_uq" UNIQUE ("order_id"),
  CONSTRAINT "checkout_idempotency_keys_key_len"
    CHECK (char_length("idempotency_key") BETWEEN 1 AND 255)
);
--> statement-breakpoint
-- NOT VALID: see header. Enforced for every INSERT/UPDATE from now on.
ALTER TABLE "cart_items"
  ADD CONSTRAINT "cart_items_qty_max" CHECK ("quantity" <= 9999) NOT VALID;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "order_inventory_restorations" (
  "order_id" uuid PRIMARY KEY NOT NULL REFERENCES "orders" ("id") ON DELETE CASCADE,
  "event_id" uuid NOT NULL,
  "to_status" "order_status" NOT NULL,
  "restored_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
GRANT SELECT, INSERT ON "order_inventory_restorations" TO app_vendor;
