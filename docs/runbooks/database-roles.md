# Database roles and row-level security

## Why this exists

Migration `0035_rls_enforcement` turns row-level security (RLS) into real
defense in depth (audit 2026-12-02, finding M-2). The tenant policies apply
to every role and are FORCEd, so even the table owner is bound by them. Two
kinds of role skip them anyway: superusers and roles with `BYPASSRLS`.
Railway's default `postgres` user is a superuser, so a service that connects
as it has no tenant isolation at the database tier at all.

This runbook sets up two roles that keep the policies in force:

| Role             | Used by                     | Privileges                                                                                     |
| ---------------- | --------------------------- | ---------------------------------------------------------------------------------------------- |
| `dankdash_owner` | migrations, `apps/workers`  | Owns the schema objects. NOSUPERUSER NOBYPASSRLS. Bound by RLS through FORCE.                  |
| `dankdash_app`   | `apps/api`, `apps/realtime` | SELECT/INSERT/UPDATE/DELETE only. Not the owner, no TRUNCATE, no DDL. NOSUPERUSER NOBYPASSRLS. |

`dankdash_app` cannot `ALTER TABLE ... DISABLE ROW LEVEL SECURITY`, drop the
append-only triggers on `order_events` / `ledger_entries` / `audit_log`, or
TRUNCATE anything. A SQL injection in the request path is limited to DML,
and RLS limits that DML. Never `GRANT dankdash_owner TO dankdash_app`: a
member of the owner role can `SET ROLE` to it, and the boot check reports
that as owning the tables.

The workers keep the owner role because the partition-maintenance job runs
DDL (`CREATE TABLE ... PARTITION OF`, `DETACH PARTITION`, `DROP TABLE`) that
only an owner can run. They have no inbound HTTP surface apart from metrics.

## What RLS covers, and what it does not

RLS at the database tier is a second line behind the app-layer filters. It
does not cover every route the same way:

| Request                                    | RLS scope                    | Database-tier isolation                                                                                                                  |
| ------------------------------------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Vendor routes (`X-Dispensary-Id`)          | `vendor` for that dispensary | Full: every dispensary-owned row of another tenant is invisible and unwritable on all nine RLS tables.                                   |
| Customer and driver routes                 | `user` for the principal     | `cart_items` only. Orders, order items, payment transactions and payouts are **not** narrowed; they rely on the app-layer filters alone. |
| Admin, public and webhook routes           | `system` (pool default)      | None. App-layer checks only.                                                                                                             |
| Guards, non-http contexts, startup, timers | `system` (pool default)      | None. App-layer checks only.                                                                                                             |
| Workers, seed, migrations                  | `system`                     | None, by design: trusted system work.                                                                                                    |

The API pool defaults to `system` on purpose. Defaulting it to `none`
(fail closed) would make every guard, listener and admin query run its own
`SET LOCAL` transaction on a reserved connection (see "Pool sizing"), and
any path that forgot to opt in would break in production. The trade-off is
that a request path the interceptor does not narrow gets no database-tier
isolation. `apps/api/test/integration/rls.enforcement.test.ts` pins both
sides: a vendor route with a broken filter leaks nothing, and a customer
order read with a broken filter does leak. Per-user order policies are a
possible follow-up. They need care because dispatch shows drivers orders
not yet assigned to them.

## Boot check

The API, realtime and workers read their own role at startup
(`verifyDatabaseRole` in `packages/db/src/db-role.ts`):

- `NODE_ENV=production` or `staging` and the role is SUPERUSER or BYPASSRLS:
  **the process refuses to start** (`DATABASE_ROLE_UNSAFE`). Staging is
  included on purpose so a misprovisioned role fails there before
  production. Staging therefore needs the roles too (see "Staging").
- Any environment, and the API or realtime role owns, or is a member of the
  role that owns, any of the nine RLS tables: a warning is logged
  (`... owns the tenant tables ...`). The workers skip this warning.
- Development and test only warn about a superuser, so a local stack on the
  default `postgres` user keeps working.

## RLS context contract

The policies read three transaction-local settings. Code never writes them
by hand; the `@dankdash/db` pool and `withRlsScope` do.

| Setting                     | Values                     | Effect                                                                                |
| --------------------------- | -------------------------- | ------------------------------------------------------------------------------------- |
| `app.rls_context`           | `system`, `vendor`, `user` | Anything else, including unset, denies every tenant row (fail closed).                |
| `app.current_dispensary_id` | dispensary uuid or empty   | When set, dispensary-owned rows outside this dispensary are invisible and unwritable. |
| `app.current_user_id`       | user uuid or empty         | When set, `cart_items` rows outside this user's carts are invisible and unwritable.   |

- Pools state their default explicitly: `createPool({ rlsContext: 'system' })`
  for the API, workers, realtime, seed and migrations. A pool that says
  nothing gets no context and sees no tenant rows.
- The API narrows each request with `DbRlsScopeInterceptor`: vendor routes run
  in `vendor` scope for the `X-Dispensary-Id` dispensary, other authenticated
  non-admin principals in `user` scope, admins and public routes stay on the
  `system` default.
- Inside a scope every statement, or every `db.transaction`, runs in its own
  transaction that begins with `SET LOCAL` for the three settings, so the
  values never leak to the next user of a pooled connection.

Tables under RLS (all FORCEd, listed in `RLS_ENFORCED_TABLES`): `orders`,
`order_items`, `cart_items`, `dispensary_listings`, `dispensary_staff`,
`payouts`, `payment_transactions`, `promo_codes`, `promo_redemptions`. A
new table that holds tenant data gets a policy built from
`public.dankdash_rls_dispensary_row(...)` (or `dankdash_rls_order_row(...)`)
and `FORCE ROW LEVEL SECURITY` in its own migration, and is added to
`RLS_ENFORCED_TABLES`.

## Pool sizing

Outside a scope, postgres-js shares pooled connections between concurrent
queries. Inside a scope (every vendor and customer request), each statement
takes a connection to itself for one pipelined round trip
(`BEGIN; SET LOCAL ...`, the statement, `COMMIT`). A request that fans out
with `Promise.all` (vendor analytics, cart validation) holds one connection
per concurrent query. Peak connections per API process are therefore
roughly the number of scoped statements in flight, and requests queue for a
connection once `DATABASE_POOL_SIZE` (default 10) is reached.

A local micro-benchmark (50 concurrent requests of 4 parallel 2 ms queries,
Postgres on the same host) took 45 to 47 ms unscoped and 50 to 70 ms scoped
at a pool size of 10, and 24 to 30 ms against 33 to 42 ms at 20. That is an
indication of the overhead, not a load test.

Before the production cutover:

- Raise `DATABASE_POOL_SIZE` on the API to 20, and keep
  `replicas x DATABASE_POOL_SIZE` for api + realtime + workers under the
  Postgres `max_connections` with at least 20 % headroom for migrations and
  operators.
- Load-test the vendor portal's heaviest pages (analytics, order queue)
  against staging and watch p95 latency and the slow-query log
  (`DATABASE_SLOW_QUERY_MS`) for connection waits. Raise the pool size
  further only if Postgres has headroom.

## Staging

Staging runs the same boot check as production, so a staging deploy of the
0035 release refuses to start until the roles exist there. Run the whole
procedure below against staging first, in the same order, before the
release reaches staging. It doubles as the rehearsal for the production
cutover.

## Procedure

Run on staging first, then on production. Phase A can happen any time
before the release. Phase B is one cutover: the release that contains
migration 0035 and the switch of `DATABASE_URL` to the new roles go live
together.

**Why one cutover.** Before 0035 the RLS tables have policies only for the
never-used `app_vendor` role, and RLS is not FORCEd, so only the owner and
superusers see their rows. A pre-0035 release connected as `dankdash_app`
matches no policy and Postgres denies by default: every read of `orders`,
`dispensary_listings`, `dispensary_staff`, `payouts` and the others returns
nothing, every write fails with 42501, and every vendor request is a 403.
The 0035 release, in turn, refuses to boot as `postgres`. So the old
release must stay on `postgres` and the new release must start on the new
roles.

Run the SQL as the Railway `postgres` superuser:

```bash
railway connect postgis   # opens psql as postgres
```

Generate each password with `openssl rand -hex 24` and store it only in the
Railway secret manager.

### Phase A: create the roles (old release keeps running on `postgres`)

None of these steps affects a service connected as `postgres`.

#### A1. Owner role and ownership transfer

The statements below are what `ownerRoleProvisioningStatements` in
`packages/db/src/db-role.ts` produces, plus the database grant. The workers
integration suite runs every job as a role built from that function.

```sql
CREATE ROLE dankdash_owner LOGIN PASSWORD '<owner-password>'
  NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT CONNECT, TEMPORARY ON DATABASE railway TO dankdash_owner;
GRANT USAGE, CREATE ON SCHEMA public TO dankdash_owner;
```

Then hand every application object in `public` to `dankdash_owner`. Objects
that belong to an extension (PostGIS, pg_trgm, ...) stay with `postgres`.
This block is safe to run again; Phase B runs it a second time.

```sql
DO $$
DECLARE
  r record;
BEGIN
  -- Tables (partitions included), views, sequences. Sequences owned by a
  -- column (serial / identity) follow their table and are skipped.
  FOR r IN
    SELECT c.oid::regclass AS obj, c.relkind
    FROM pg_catalog.pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid
          AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i'))))
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO "dankdash_owner"',
      CASE r.relkind
        WHEN 'S' THEN 'SEQUENCE'
        WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW'
        ELSE 'TABLE'
      END,
      r.obj);
  END LOOP;

  -- Functions and procedures (partition helpers, RLS accessors, triggers).
  FOR r IN
    SELECT p.oid::regprocedure AS obj
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER ROUTINE %s OWNER TO "dankdash_owner"', r.obj);
  END LOOP;

  -- Enum and domain types.
  FOR r IN
    SELECT t.oid::regtype AS obj
    FROM pg_catalog.pg_type t
    WHERE t.typnamespace = 'public'::regnamespace
      AND t.typtype IN ('e', 'd')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO "dankdash_owner"', r.obj);
  END LOOP;
END$$;
```

#### A2. Application role

The role and table grants are the set `appRoleProvisioningStatements`
produces, and the default privileges are `appDefaultPrivilegeStatements`.
The API integration suite runs the app as a role built from the first, and
the workers suite checks that a partition the owner creates is writable by
a role given the second.

```sql
CREATE ROLE dankdash_app LOGIN PASSWORD '<app-password>'
  NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT CONNECT ON DATABASE railway TO dankdash_app;
GRANT USAGE ON SCHEMA public TO dankdash_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dankdash_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dankdash_app;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.dankdash_schema_migrations FROM dankdash_app;

-- Tables and partitions created later by migrations or the partition jobs.
ALTER DEFAULT PRIVILEGES FOR ROLE dankdash_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dankdash_app;
ALTER DEFAULT PRIVILEGES FOR ROLE dankdash_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO dankdash_app;
```

#### A3. Verify the roles

```sql
SELECT rolname, rolsuper, rolbypassrls
FROM pg_roles WHERE rolname IN ('dankdash_owner', 'dankdash_app');
-- expect rolsuper = f and rolbypassrls = f for both

SELECT tablename, tableowner FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('orders', 'order_items', 'cart_items', 'dispensary_listings',
                    'dispensary_staff', 'payouts', 'payment_transactions',
                    'promo_codes', 'promo_redemptions');
-- expect dankdash_owner on every row

SELECT pg_has_role('dankdash_app', 'dankdash_owner', 'MEMBER');
-- expect f
```

#### A4. Prepare the new URLs without deploying them

Build each URL from the `postgis` service's host, port and database with the
role's credentials:

| Service  | `DATABASE_URL` role |
| -------- | ------------------- |
| api      | `dankdash_app`      |
| realtime | `dankdash_app`      |
| workers  | `dankdash_owner`    |

Keep them in the secret manager. **Do not set them on the running
services yet.** On Railway, saving a variable redeploys the service's
current release, so setting `DATABASE_URL` to `dankdash_app` now would
redeploy the pre-0035 release on a role that sees no rows (see "Why one
cutover").

Also raise the API's `DATABASE_POOL_SIZE` (see "Pool sizing") with the
same care: it can go out with the cutover deploy.

### Phase B: cutover (one window)

1. **Re-run the ownership transfer.** The old release's partition jobs
   still run as `postgres`, so partitions they created since Phase A belong
   to `postgres`, and the owner could not later detach or drop them. Run
   the A1 `DO $$ ... $$` block again, then the two `GRANT ... ON ALL ...`
   lines from A2. Both are safe to repeat.
2. **Apply the migration with the owner URL.** The old release is still on
   `postgres`, which skips RLS, so it keeps working with 0035 applied.

   ```bash
   DATABASE_URL=<dankdash_owner url> pnpm --filter @dankdash/db migrate
   ```

3. **Stage the variables and deploy the new release in one step.** For
   api, realtime and workers, set `DATABASE_URL` (and the new
   `DATABASE_POOL_SIZE`) without triggering a deploy, then deploy the 0035
   release:

   ```bash
   railway variables --service api --skip-deploys \
     --set "DATABASE_URL=<dankdash_app url>" --set "DATABASE_POOL_SIZE=20"
   railway variables --service realtime --skip-deploys --set "DATABASE_URL=<dankdash_app url>"
   railway variables --service workers --skip-deploys --set "DATABASE_URL=<dankdash_owner url>"
   ```

   (Check `railway variables --help` for the flag on your CLI version.) In
   the dashboard, the same thing is editing the variables and deploying the
   staged changes together with the new image. Each service may come up
   in any order: an old instance still on `postgres` and a new one on its
   role both work against the migrated database.

4. **Confirm.** In each service's boot logs there is no
   `row-level security policies are not enforced` or `owns the tenant tables`
   warning, and no `DATABASE_ROLE_UNSAFE`. Then, in psql as `postgres`:

   ```sql
   SET ROLE dankdash_app;
   SELECT count(*) FROM orders;               -- expect 0: no RLS context, fail closed
   SET app.rls_context = 'system';
   SELECT count(*) > 0 FROM orders;           -- expect t on a populated database
   RESET app.rls_context;
   RESET ROLE;
   ```

## Rollback

A pre-0035 release cannot run as `dankdash_app` or `dankdash_owner` while
0035 is applied (no context: no rows), and cannot run as `dankdash_app`
after 0035 is rolled back either (the old policies never cover it). Roll
back in this order:

1. Set `DATABASE_URL` for api, realtime and workers back to the `postgres`
   URL (`${{postgis.DATABASE_URL}}`) and deploy the previous release in the
   same step, as in Phase B step 3. A superuser skips RLS, so the old
   release works whether or not 0035 is still applied.
2. Roll the migration back with the owner (or `postgres`) URL:

   ```bash
   DATABASE_URL=<dankdash_owner url> pnpm --filter @dankdash/db migrate:rollback
   ```

3. Leave the roles and the ownership transfer in place. Nothing connects
   as them until the next cutover, which starts again at Phase B.

Never point a 0035 release at the `postgres` superuser to "fix" a boot
failure in production or staging: the boot check refuses it on purpose.
