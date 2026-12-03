-- ============================================================================
-- DankDash — 0030_driver_lifecycle
--
-- Driver-lifecycle remediation (audit 2026-12-02: C-1, H-12, H-21).
--
-- 1. Driver document keys (H-21). Onboarding documents now upload to the
--    PRIVATE bucket (`R2_PRIVATE_BUCKET_NAME`) under
--    `drivers/<userId>/documents/`, and the application persists the
--    server-verified object keys. `insurance_doc_key` already existed; the
--    license and registration scans get their own columns. Keys only, never
--    the bytes; the objects stay Restricted and are reachable only through
--    short-lived presigned GETs.
--
-- 2. `order_inventory_restorations` (H-12 restock). The driver return and
--    vendor cancel paths put stock back on the shelf in the same tx as the
--    transition, one-shot per order via this table's primary key. The table
--    is the SAME ledger the order-events package (0029) creates for its
--    in-transition restore hook, with an identical shape; it is created here
--    with IF NOT EXISTS so whichever of 0029 / 0030 lands first owns it and
--    the two restore paths can never double-restock an order. See the
--    "Inventory restoration ledger" section of the remediation contracts doc.
--
-- 3. Data repair for wedged drivers (C-1). Before this release a driver's
--    `current_order_id` / `en_route_*` status was never cleared after a
--    delivery, so every driver who completed one order is stuck. Release
--    every driver whose current order is already terminal, plus every driver
--    left in an `en_route_*` status with no current order. The released
--    driver goes back to `online` when they still have an open shift (they
--    are on the clock and dispatchable) and to `offline` otherwise. Orders
--    are not touched. The repair is idempotent: a second run matches nothing.
--
-- 4. `age_verifications.decision_final` (C-4, M-24). Veriff `resubmission`
--    and `expired` keep the same verification id open, so the row they write
--    is non-final and the session's final decision (approved / declined /
--    server-side refusal) later overwrites it in place instead of being
--    dropped by ON CONFLICT DO NOTHING. Existing rows default to final: the
--    old write path never rewrote a row, so treating them as settled keeps
--    their history unchanged.
--
-- 5. Role repair for premature promotions (L-3). The old apply path set
--    `users.role = 'driver'` at submit time. Every account still holding
--    `driver` while its application is pending (`background_check_passed_at
--    IS NULL`) goes back to `customer`; admin activation promotes it again.
--    Staff and admin accounts that applied were demoted by the same path and
--    their previous role is not in the database; they are not guessed here.
--    docs/runbooks/driver-role-repair.md has the review query ops runs to
--    restore them. Idempotent: a second run matches nothing.
-- ============================================================================

ALTER TABLE "drivers" ADD COLUMN "license_doc_key" text;
--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "registration_doc_key" text;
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
UPDATE "drivers" AS d
SET "current_order_id" = NULL,
    "current_status" = CASE
      WHEN EXISTS (
        SELECT 1 FROM "driver_shifts" AS s
        WHERE s."driver_id" = d."id" AND s."ended_at" IS NULL
      ) THEN 'online'::driver_status
      ELSE 'offline'::driver_status
    END,
    "last_status_change_at" = now(),
    "updated_at" = now()
WHERE (
    d."current_order_id" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "orders" AS o
      WHERE o."id" = d."current_order_id"
        AND o."status" IN (
          'payment_failed', 'rejected', 'dispatch_failed', 'delivered',
          'returned_to_store', 'canceled', 'disputed'
        )
    )
  )
  OR (
    d."current_order_id" IS NULL
    AND d."current_status" IN ('en_route_pickup', 'en_route_dropoff')
  );
--> statement-breakpoint
ALTER TABLE "age_verifications" ADD COLUMN "decision_final" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
UPDATE "users" AS u
SET "role" = 'customer'::user_role,
    "updated_at" = now()
WHERE u."role" = 'driver'::user_role
  AND EXISTS (
    SELECT 1 FROM "drivers" AS d
    WHERE d."user_id" = u."id" AND d."background_check_passed_at" IS NULL
  );
