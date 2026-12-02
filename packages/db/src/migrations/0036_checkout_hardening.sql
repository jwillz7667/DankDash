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
-- Additive only (one new table, one new constraint). No backfill.
-- ============================================================================

CREATE TABLE "checkout_idempotency_keys" (
  "user_id"         uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "idempotency_key" text NOT NULL,
  "order_id"        uuid NOT NULL REFERENCES "orders"("id") ON DELETE CASCADE,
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
