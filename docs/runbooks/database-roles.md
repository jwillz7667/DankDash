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
and RLS limits that DML.

The workers keep the owner role because the partition-maintenance job runs
DDL (`CREATE TABLE ... PARTITION OF`, `DETACH PARTITION`, `DROP TABLE`) that
only an owner can run. They have no inbound HTTP surface apart from metrics.

## Boot check

The API, realtime and workers read their own role at startup
(`verifyDatabaseRole` in `packages/db/src/db-role.ts`):

- `NODE_ENV=production` or `staging` and the role is SUPERUSER or BYPASSRLS:
  **the process refuses to start** (`DATABASE_ROLE_UNSAFE`).
- Any environment and the API or realtime role owns the tenant tables: a
  warning is logged (`... owns the tenant tables ...`).
- Development and test only warn about a superuser, so a local stack on the
  default `postgres` user keeps working.

**Release order matters.** Create the roles and switch the Railway variables
(steps 1 to 4) _before_ deploying the release that contains migration 0035
to production. Otherwise the API, realtime and workers refuse to boot.

## RLS context contract

The policies read three transaction-local settings. Code never writes them
by hand; the `@dankdash/db` pool does.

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

Tables under RLS (all FORCEd): `orders`, `order_items`, `cart_items`,
`dispensary_listings`, `dispensary_staff`, `payouts`, `payment_transactions`,
`promo_codes`, `promo_redemptions`. A new table that holds tenant data gets a
policy built from `public.dankdash_rls_dispensary_row(...)` (or
`dankdash_rls_order_row(...)`) and `FORCE ROW LEVEL SECURITY` in its own
migration.

## Procedure

Run steps 1 to 3 as the Railway `postgres` superuser:

```bash
railway connect postgis   # opens psql as postgres
```

Generate each password with `openssl rand -hex 24` and store it only in the
Railway secret manager.

### 1. Owner role and ownership transfer

```sql
CREATE ROLE dankdash_owner LOGIN PASSWORD '<owner-password>'
  NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT CONNECT, TEMPORARY ON DATABASE railway TO dankdash_owner;
GRANT USAGE, CREATE ON SCHEMA public TO dankdash_owner;

-- Hand every application object in public to dankdash_owner. Objects that
-- belong to an extension (PostGIS, pg_trgm, ...) stay with postgres.
DO $$
DECLARE
  r record;
BEGIN
  -- Tables (partitions included), views, sequences. Sequences owned by a
  -- column (serial / identity) follow their table and are skipped.
  FOR r IN
    SELECT c.oid::regclass AS obj, c.relkind
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
          AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i'))))
  LOOP
    EXECUTE format(
      'ALTER %s %s OWNER TO dankdash_owner',
      CASE r.relkind
        WHEN 'S' THEN 'SEQUENCE'
        WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW'
        ELSE 'TABLE'
      END,
      r.obj);
  END LOOP;

  -- Functions (partition helpers, RLS accessors, triggers).
  FOR r IN
    SELECT p.oid::regprocedure AS obj
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER ROUTINE %s OWNER TO dankdash_owner', r.obj);
  END LOOP;

  -- Enum and domain types.
  FOR r IN
    SELECT t.oid::regtype AS obj
    FROM pg_type t
    WHERE t.typnamespace = 'public'::regnamespace
      AND t.typtype IN ('e', 'd')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO dankdash_owner', r.obj);
  END LOOP;
END$$;
```

### 2. Application role

The role and table grants below are the set `appRoleProvisioningStatements`
in `packages/db/src/db-role.ts` produces, plus the database CONNECT grant and
default privileges a long-lived database needs. The API integration suite runs
the app as a role built from that function, so the suite proves the API works
with exactly these table privileges.

```sql
CREATE ROLE dankdash_app LOGIN PASSWORD '<app-password>'
  NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT CONNECT ON DATABASE railway TO dankdash_app;
GRANT USAGE ON SCHEMA public TO dankdash_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dankdash_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dankdash_app;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.dankdash_schema_migrations FROM dankdash_app;

-- Tables and partitions created later by migrations or the partition job.
ALTER DEFAULT PRIVILEGES FOR ROLE dankdash_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dankdash_app;
ALTER DEFAULT PRIVILEGES FOR ROLE dankdash_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO dankdash_app;
```

### 3. Verify the roles

```sql
SELECT rolname, rolsuper, rolbypassrls
FROM pg_roles WHERE rolname IN ('dankdash_owner', 'dankdash_app');
-- expect rolsuper = f and rolbypassrls = f for both

SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'orders';
-- expect dankdash_owner

SET ROLE dankdash_app;
SELECT count(*) FROM orders;               -- expect 0: no RLS context, fail closed
SET app.rls_context = 'system';
SELECT count(*) > 0 FROM orders;           -- expect t on a populated database
RESET app.rls_context;
RESET ROLE;
```

### 4. Point the services at the roles

Build each URL from the `postgis` service's host, port and database with the
role's credentials, and set it on the service:

| Service  | `DATABASE_URL` role |
| -------- | ------------------- |
| api      | `dankdash_app`      |
| realtime | `dankdash_app`      |
| workers  | `dankdash_owner`    |

Run migrations with the owner URL:

```bash
DATABASE_URL=<dankdash_owner url> pnpm --filter @dankdash/db migrate
```

### 5. Deploy and confirm

Deploy the release. In each service's boot logs confirm there is no
`row-level security policies are not enforced` or `owns the tenant tables`
warning. The workers log no ownership warning by design.

## Rollback

- Code: redeploy the previous release. Its pools set no RLS context, so it
  needs migration 0035 rolled back first
  (`pnpm --filter @dankdash/db migrate:rollback`, owner URL), which restores
  the old `TO app_vendor` policies that never applied to these roles.
- Roles can stay in place; they are compatible with both releases.
- Never point a production service at the `postgres` superuser to "fix" a
  boot failure: the boot check refuses it on purpose.
