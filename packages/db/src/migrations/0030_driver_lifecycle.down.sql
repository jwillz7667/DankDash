-- Rollback for 0030_driver_lifecycle.
--
-- Drops the two driver document-key columns. Their values are object keys in
-- the private bucket; the objects themselves are untouched, so ops can re-link
-- them from the bucket listing if this rollback is ever run in anger.
--
-- `order_inventory_restorations` is deliberately NOT dropped: the same ledger
-- is owned by 0029_order_transition_outbox when that migration is present,
-- and dropping it would re-arm a second restore for every order already
-- restocked. It is an additive table and harmless when unused.
--
-- The wedged-driver data repair is not reversible and must not be: reverting
-- it would re-wedge drivers on terminal orders. The same holds for the L-3
-- role repair: re-promoting pending applicants would hand unvetted accounts
-- the driver routes again.
--
-- Dropping `age_verifications.decision_final` loses only the final/non-final
-- marker; the rows and their outcomes stay.
ALTER TABLE "age_verifications" DROP COLUMN IF EXISTS "decision_final";
--> statement-breakpoint
ALTER TABLE "drivers" DROP COLUMN IF EXISTS "registration_doc_key";
--> statement-breakpoint
ALTER TABLE "drivers" DROP COLUMN IF EXISTS "license_doc_key";
