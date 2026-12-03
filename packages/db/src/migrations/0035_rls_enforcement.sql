-- 0035_rls_enforcement — make row-level security real defense in depth
-- (audit 2026-12-02 finding M-2).
--
-- Before: every tenant policy was `FOR ALL TO app_vendor`, a role no
-- connection ever assumed; RLS was not FORCEd, so the table owner (the role
-- the API connected as) skipped it; and `cart_items` had no policy at all.
-- The policies therefore never applied to a single production query.
--
-- After: one policy per tenant table that applies to every role (no TO
-- clause = PUBLIC), FORCE ROW LEVEL SECURITY so the owner is bound as well,
-- and a policy on `cart_items`. Only SUPERUSER / BYPASSRLS roles skip them,
-- and the API, workers and realtime refuse to boot as such a role in
-- production (`verifyDatabaseRole`).
--
-- The policies read three transaction-local GUCs (see packages/db/src/rls.ts):
--
--   app.rls_context            'system' | 'vendor' | 'user'. Unset or any
--                              other value is 'none': every row is denied.
--                              Fail closed: a session must say what it is.
--   app.current_dispensary_id  when set, a dispensary-owned row is visible
--                              and writable only if it belongs to this
--                              dispensary, whatever the context.
--   app.current_user_id        when set, a cart_items row is visible and
--                              writable only if its cart belongs to this user.
--
-- Dispensary-owned tables with no dispensary scope are open to the 'system'
-- and 'user' contexts (customers legitimately read every store's listings and
-- decrement their stock at checkout; the app layer authorizes those rows).
-- cart_items with no user scope is open to 'system' only.
--
-- Referential-integrity checks and cascades bypass RLS by design, so foreign
-- keys keep working across scopes.
--
-- Additive for data: no rows are touched. Cutover risk: a process whose
-- sessions set no context now sees no tenant rows. The pools of the API,
-- workers, realtime, seed and the migration runner all set
-- app.rls_context=system as a connection startup parameter, so deploying the
-- code in the same release as this migration is required.

-- ---------------------------------------------------------------------------
-- Scope accessors. STABLE SQL functions so the planner inlines them; the
-- casts fail loudly on a malformed GUC rather than matching nothing quietly.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dankdash_rls_context()
RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT CASE pg_catalog.current_setting('app.rls_context', true)
    WHEN 'system' THEN 'system'
    WHEN 'vendor' THEN 'vendor'
    WHEN 'user'   THEN 'user'
    ELSE 'none'
  END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.dankdash_rls_dispensary_scope()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT NULLIF(pg_catalog.current_setting('app.current_dispensary_id', true), '')::uuid
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.dankdash_rls_user_scope()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT NULLIF(pg_catalog.current_setting('app.current_user_id', true), '')::uuid
$$;
--> statement-breakpoint
-- Visibility of a row owned by `owner_dispensary` (NULL = not owned by any
-- dispensary, e.g. a platform promo code or a driver payout).
CREATE OR REPLACE FUNCTION public.dankdash_rls_dispensary_row(owner_dispensary uuid)
RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN public.dankdash_rls_dispensary_scope() IS NULL
      THEN public.dankdash_rls_context() IN ('system', 'user')
    ELSE COALESCE(owner_dispensary = public.dankdash_rls_dispensary_scope(), false)
  END
$$;
--> statement-breakpoint
-- Visibility of a row reached through an order (order_items,
-- payment_transactions). The EXISTS only runs under a dispensary scope, so
-- system-context scans pay no per-row subquery.
CREATE OR REPLACE FUNCTION public.dankdash_rls_order_row(row_order_id uuid)
RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN public.dankdash_rls_dispensary_scope() IS NULL
      THEN public.dankdash_rls_context() IN ('system', 'user')
    ELSE EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = row_order_id
        AND o.dispensary_id = public.dankdash_rls_dispensary_scope()
    )
  END
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Replace the inert `TO app_vendor` policies.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS orders_vendor_isolation ON "orders";
--> statement-breakpoint
DROP POLICY IF EXISTS order_items_vendor_isolation ON "order_items";
--> statement-breakpoint
DROP POLICY IF EXISTS listings_vendor_isolation ON "dispensary_listings";
--> statement-breakpoint
DROP POLICY IF EXISTS staff_vendor_isolation ON "dispensary_staff";
--> statement-breakpoint
DROP POLICY IF EXISTS payouts_vendor_isolation ON "payouts";
--> statement-breakpoint
DROP POLICY IF EXISTS ptx_vendor_isolation ON "payment_transactions";
--> statement-breakpoint
DROP POLICY IF EXISTS promo_codes_vendor_isolation ON "promo_codes";
--> statement-breakpoint
DROP POLICY IF EXISTS promo_redemptions_vendor_isolation ON "promo_redemptions";
--> statement-breakpoint

CREATE POLICY orders_tenant_isolation ON "orders" FOR ALL
  USING (public.dankdash_rls_dispensary_row("dispensary_id"))
  WITH CHECK (public.dankdash_rls_dispensary_row("dispensary_id"));
--> statement-breakpoint
CREATE POLICY order_items_tenant_isolation ON "order_items" FOR ALL
  USING (public.dankdash_rls_order_row("order_id"))
  WITH CHECK (public.dankdash_rls_order_row("order_id"));
--> statement-breakpoint
CREATE POLICY listings_tenant_isolation ON "dispensary_listings" FOR ALL
  USING (public.dankdash_rls_dispensary_row("dispensary_id"))
  WITH CHECK (public.dankdash_rls_dispensary_row("dispensary_id"));
--> statement-breakpoint
CREATE POLICY staff_tenant_isolation ON "dispensary_staff" FOR ALL
  USING (public.dankdash_rls_dispensary_row("dispensary_id"))
  WITH CHECK (public.dankdash_rls_dispensary_row("dispensary_id"));
--> statement-breakpoint
-- A dispensary scope sees only its own dispensary payouts, never driver ones.
CREATE POLICY payouts_tenant_isolation ON "payouts" FOR ALL
  USING (public.dankdash_rls_dispensary_row(
    CASE WHEN "recipient_type" = 'dispensary' THEN "recipient_id" END))
  WITH CHECK (public.dankdash_rls_dispensary_row(
    CASE WHEN "recipient_type" = 'dispensary' THEN "recipient_id" END));
--> statement-breakpoint
CREATE POLICY ptx_tenant_isolation ON "payment_transactions" FOR ALL
  USING (public.dankdash_rls_order_row("order_id"))
  WITH CHECK (public.dankdash_rls_order_row("order_id"));
--> statement-breakpoint
-- Platform coupons (dispensary_id NULL) are invisible to a dispensary scope.
CREATE POLICY promo_codes_tenant_isolation ON "promo_codes" FOR ALL
  USING (public.dankdash_rls_dispensary_row("dispensary_id"))
  WITH CHECK (public.dankdash_rls_dispensary_row("dispensary_id"));
--> statement-breakpoint
CREATE POLICY promo_redemptions_tenant_isolation ON "promo_redemptions" FOR ALL
  USING (
    CASE
      WHEN public.dankdash_rls_dispensary_scope() IS NULL
        THEN public.dankdash_rls_context() IN ('system', 'user')
      ELSE EXISTS (
        SELECT 1 FROM public.promo_codes p
        WHERE p.id = "promo_redemptions".promo_id
          AND p.dispensary_id = public.dankdash_rls_dispensary_scope()
      )
    END)
  WITH CHECK (
    CASE
      WHEN public.dankdash_rls_dispensary_scope() IS NULL
        THEN public.dankdash_rls_context() IN ('system', 'user')
      ELSE EXISTS (
        SELECT 1 FROM public.promo_codes p
        WHERE p.id = "promo_redemptions".promo_id
          AND p.dispensary_id = public.dankdash_rls_dispensary_scope()
      )
    END);
--> statement-breakpoint

-- cart_items: user-scoped. With a user scope only that user's cart lines;
-- without one only system work (cart expiry, admin tooling). A vendor scope
-- never sees carts.
ALTER TABLE "cart_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cart_items_user_isolation ON "cart_items" FOR ALL
  USING (
    CASE
      WHEN public.dankdash_rls_user_scope() IS NULL
        THEN public.dankdash_rls_context() = 'system'
      ELSE EXISTS (
        SELECT 1 FROM public.carts c
        WHERE c.id = "cart_items".cart_id
          AND c.user_id = public.dankdash_rls_user_scope()
      )
    END)
  WITH CHECK (
    CASE
      WHEN public.dankdash_rls_user_scope() IS NULL
        THEN public.dankdash_rls_context() = 'system'
      ELSE EXISTS (
        SELECT 1 FROM public.carts c
        WHERE c.id = "cart_items".cart_id
          AND c.user_id = public.dankdash_rls_user_scope()
      )
    END);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- FORCE: the table owner is bound by the policies too.
-- ---------------------------------------------------------------------------
ALTER TABLE "orders" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "order_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cart_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "dispensary_listings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "dispensary_staff" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "payouts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "payment_transactions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "promo_codes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "promo_redemptions" FORCE ROW LEVEL SECURITY;
