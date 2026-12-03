-- Reverse of 0035_rls_enforcement: drop the all-role policies, un-FORCE RLS,
-- drop the cart_items policy (and RLS on it), restore the original
-- `TO app_vendor` policies from 0000_init / 0020_promo_codes, and drop the
-- scope accessor functions.
ALTER TABLE "orders" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "order_items" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cart_items" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "dispensary_listings" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "dispensary_staff" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "payouts" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "payment_transactions" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "promo_codes" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "promo_redemptions" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

DROP POLICY IF EXISTS cart_items_user_isolation ON "cart_items";
--> statement-breakpoint
ALTER TABLE "cart_items" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS orders_tenant_isolation ON "orders";
--> statement-breakpoint
DROP POLICY IF EXISTS order_items_tenant_isolation ON "order_items";
--> statement-breakpoint
DROP POLICY IF EXISTS listings_tenant_isolation ON "dispensary_listings";
--> statement-breakpoint
DROP POLICY IF EXISTS staff_tenant_isolation ON "dispensary_staff";
--> statement-breakpoint
DROP POLICY IF EXISTS payouts_tenant_isolation ON "payouts";
--> statement-breakpoint
DROP POLICY IF EXISTS ptx_tenant_isolation ON "payment_transactions";
--> statement-breakpoint
DROP POLICY IF EXISTS promo_codes_tenant_isolation ON "promo_codes";
--> statement-breakpoint
DROP POLICY IF EXISTS promo_redemptions_tenant_isolation ON "promo_redemptions";
--> statement-breakpoint

CREATE POLICY orders_vendor_isolation ON "orders" FOR ALL TO app_vendor
  USING ("dispensary_id" = current_setting('app.current_dispensary_id', true)::uuid)
  WITH CHECK ("dispensary_id" = current_setting('app.current_dispensary_id', true)::uuid);
--> statement-breakpoint
CREATE POLICY order_items_vendor_isolation ON "order_items" FOR ALL TO app_vendor
  USING (EXISTS (
    SELECT 1 FROM "orders" o
    WHERE o.id = "order_items".order_id
      AND o.dispensary_id = current_setting('app.current_dispensary_id', true)::uuid
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM "orders" o
    WHERE o.id = "order_items".order_id
      AND o.dispensary_id = current_setting('app.current_dispensary_id', true)::uuid
  ));
--> statement-breakpoint
CREATE POLICY listings_vendor_isolation ON "dispensary_listings" FOR ALL TO app_vendor
  USING ("dispensary_id" = current_setting('app.current_dispensary_id', true)::uuid)
  WITH CHECK ("dispensary_id" = current_setting('app.current_dispensary_id', true)::uuid);
--> statement-breakpoint
CREATE POLICY staff_vendor_isolation ON "dispensary_staff" FOR ALL TO app_vendor
  USING ("dispensary_id" = current_setting('app.current_dispensary_id', true)::uuid)
  WITH CHECK ("dispensary_id" = current_setting('app.current_dispensary_id', true)::uuid);
--> statement-breakpoint
CREATE POLICY payouts_vendor_isolation ON "payouts" FOR ALL TO app_vendor
  USING ("recipient_type" = 'dispensary'
         AND "recipient_id" = current_setting('app.current_dispensary_id', true)::uuid)
  WITH CHECK ("recipient_type" = 'dispensary'
              AND "recipient_id" = current_setting('app.current_dispensary_id', true)::uuid);
--> statement-breakpoint
CREATE POLICY ptx_vendor_isolation ON "payment_transactions" FOR ALL TO app_vendor
  USING (EXISTS (
    SELECT 1 FROM "orders" o
    WHERE o.id = "payment_transactions".order_id
      AND o.dispensary_id = current_setting('app.current_dispensary_id', true)::uuid
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM "orders" o
    WHERE o.id = "payment_transactions".order_id
      AND o.dispensary_id = current_setting('app.current_dispensary_id', true)::uuid
  ));
--> statement-breakpoint
CREATE POLICY promo_codes_vendor_isolation ON "promo_codes" FOR ALL TO app_vendor
  USING ("dispensary_id" = current_setting('app.current_dispensary_id', true)::uuid)
  WITH CHECK ("dispensary_id" = current_setting('app.current_dispensary_id', true)::uuid);
--> statement-breakpoint
CREATE POLICY promo_redemptions_vendor_isolation ON "promo_redemptions" FOR ALL TO app_vendor
  USING (EXISTS (
    SELECT 1 FROM "promo_codes" p
    WHERE p.id = "promo_redemptions".promo_id
      AND p.dispensary_id = current_setting('app.current_dispensary_id', true)::uuid
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM "promo_codes" p
    WHERE p.id = "promo_redemptions".promo_id
      AND p.dispensary_id = current_setting('app.current_dispensary_id', true)::uuid
  ));
--> statement-breakpoint

DROP FUNCTION IF EXISTS public.dankdash_rls_order_row(uuid);
--> statement-breakpoint
DROP FUNCTION IF EXISTS public.dankdash_rls_dispensary_row(uuid);
--> statement-breakpoint
DROP FUNCTION IF EXISTS public.dankdash_rls_user_scope();
--> statement-breakpoint
DROP FUNCTION IF EXISTS public.dankdash_rls_dispensary_scope();
--> statement-breakpoint
DROP FUNCTION IF EXISTS public.dankdash_rls_context();
