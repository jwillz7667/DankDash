/**
 * Boot-time check of the Postgres role a process connects as.
 *
 * Row-level security (migration 0035) is enforced for every role except
 * superusers and roles with BYPASSRLS: for those Postgres skips policies
 * entirely, FORCE ROW LEVEL SECURITY included. A production process that
 * connects as such a role silently runs with no tenant isolation at the
 * database tier, so `verifyDatabaseRole` refuses to let it boot. Outside
 * production it only warns, so local stacks on the default `postgres`
 * superuser keep working.
 *
 * Owning the tenant tables is reported separately. FORCE keeps the owner
 * inside the policies, but an owner can still `ALTER TABLE ... DISABLE ROW
 * LEVEL SECURITY`, drop the append-only triggers or TRUNCATE, so request-
 * serving processes should connect as the non-owner `dankdash_app` role
 * (docs/runbooks/database-roles.md). "Owner" here includes membership: a role
 * granted `dankdash_owner` (a common ops shortcut) can `SET ROLE` to it, or
 * inherits its rights outright, so it counts as an owner. Every table in
 * `RLS_ENFORCED_TABLES` is checked, not just one. Processes that legitimately
 * run DDL (the workers' partition maintenance) pass `allowTableOwner`.
 */
import { DomainError, type ErrorDetails } from '@dankdash/types';
import { type Pool } from './client.js';
import { MIGRATIONS_TABLE } from './migrate.js';
import { RLS_ENFORCED_TABLES } from './rls.js';
import type { Logger } from 'pino';

export class DatabaseRoleUnsafeError extends DomainError {
  public readonly code = 'DATABASE_ROLE_UNSAFE';
  public readonly statusCode = 500;

  constructor(message: string, details: ErrorDetails = {}) {
    super(message, details);
  }
}

export interface DatabaseRoleFacts {
  readonly roleName: string;
  readonly superuser: boolean;
  readonly bypassRls: boolean;
  /**
   * The role owns, or is a member of the role that owns, at least one table
   * in `RLS_ENFORCED_TABLES`. Always true for a superuser.
   */
  readonly ownsTenantTables: boolean;
}

export interface VerifyDatabaseRoleOptions {
  /**
   * `true` in production and staging: an RLS-bypassing role is fatal, not a
   * warning. Staging is included on purpose (contracts doc, M-2): it runs the
   * production role layout so a misprovisioned role fails there first.
   */
  readonly production: boolean;
  readonly logger: Logger;
  /** The process runs DDL and is expected to own the schema objects. */
  readonly allowTableOwner?: boolean;
}

interface RoleRow {
  readonly role_name: string;
  readonly superuser: boolean;
  readonly bypass_rls: boolean;
  readonly owns_tenant_tables: boolean;
}

export async function readDatabaseRoleFacts(pool: Pool): Promise<DatabaseRoleFacts> {
  const rows = await pool.sql<RoleRow[]>`
    SELECT r.rolname AS role_name,
           r.rolsuper AS superuser,
           r.rolbypassrls AS bypass_rls,
           EXISTS (
             SELECT 1 FROM pg_catalog.pg_tables t
             WHERE t.schemaname = 'public'
               AND t.tablename = ANY(${[...RLS_ENFORCED_TABLES]})
               AND pg_catalog.pg_has_role(current_user, t.tableowner, 'MEMBER')
           ) AS owns_tenant_tables
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = current_user
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new DatabaseRoleUnsafeError('could not resolve the connected database role');
  }
  return {
    roleName: row.role_name,
    superuser: row.superuser,
    bypassRls: row.bypass_rls,
    ownsTenantTables: row.owns_tenant_tables,
  };
}

/**
 * Decide what to do about `facts`. Pure so the policy is unit-testable
 * without a database: throws in production for an RLS-bypassing role,
 * otherwise returns the warnings to log.
 */
export function assessDatabaseRole(
  facts: DatabaseRoleFacts,
  opts: { readonly production: boolean; readonly allowTableOwner?: boolean },
): readonly string[] {
  const warnings: string[] = [];
  const bypasses = facts.superuser || facts.bypassRls;
  if (bypasses) {
    const reason = facts.superuser ? 'SUPERUSER' : 'BYPASSRLS';
    if (opts.production) {
      throw new DatabaseRoleUnsafeError(
        `refusing to start: database role "${facts.roleName}" has ${reason}, which skips every row-level security policy. Connect as the dankdash_app role (NOSUPERUSER NOBYPASSRLS).`,
        { role: facts.roleName, reason },
      );
    }
    warnings.push(
      `database role "${facts.roleName}" has ${reason}; row-level security policies are not enforced for this connection`,
    );
  }
  if (facts.ownsTenantTables && opts.allowTableOwner !== true) {
    warnings.push(
      `database role "${facts.roleName}" owns the tenant tables; it can disable row-level security and the append-only triggers. Connect as the non-owner dankdash_app role.`,
    );
  }
  return warnings;
}

export async function verifyDatabaseRole(
  pool: Pool,
  opts: VerifyDatabaseRoleOptions,
): Promise<DatabaseRoleFacts> {
  const facts = await readDatabaseRoleFacts(pool);
  const warnings = assessDatabaseRole(facts, opts);
  for (const message of warnings) {
    opts.logger.warn({ role: facts.roleName }, message);
  }
  return facts;
}

const ROLE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/u;

/**
 * The privilege set of the request-serving application role: DML on the
 * public schema and nothing else. No ownership (cannot ALTER, DISABLE ROW
 * LEVEL SECURITY or drop triggers), no TRUNCATE (cannot wipe the append-only
 * ledgers), no writes to the migration ledger, and NOSUPERUSER NOBYPASSRLS so
 * every tenant policy applies. Mirrors docs/runbooks/database-roles.md, and
 * is what the API integration suite runs the app as, so the suite proves the
 * policies hold for the production role.
 *
 * `roleName` must be a plain lower-case identifier; `password` is embedded
 * as a quoted literal (single quotes doubled).
 */
export function appRoleProvisioningStatements(
  roleName: string,
  password: string,
): readonly string[] {
  if (!ROLE_NAME_RE.test(roleName)) {
    throw new DatabaseRoleUnsafeError('application role name must be a plain identifier', {
      roleName,
    });
  }
  const literal = `'${password.replaceAll("'", "''")}'`;
  return [
    `CREATE ROLE "${roleName}" LOGIN PASSWORD ${literal} NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`,
    `GRANT USAGE ON SCHEMA public TO "${roleName}"`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${roleName}"`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${roleName}"`,
    `REVOKE INSERT, UPDATE, DELETE ON TABLE public.${MIGRATIONS_TABLE} FROM "${roleName}"`,
  ];
}

function assertRoleName(roleName: string, field: string): string {
  if (!ROLE_NAME_RE.test(roleName)) {
    throw new DatabaseRoleUnsafeError(`${field} must be a plain identifier`, { roleName });
  }
  return `"${roleName}"`;
}

/**
 * The schema-owner role the workers and migrations connect as, and the
 * transfer of every application object in `public` to it. NOSUPERUSER
 * NOBYPASSRLS, so FORCEd row-level security binds it like any other role;
 * it keeps the DDL rights partition maintenance needs. Objects that belong
 * to an extension (PostGIS, pg_trgm, ...) stay with their current owner, and
 * sequences owned by a column follow their table.
 *
 * Mirrors step A1 of docs/runbooks/database-roles.md and must be run by a
 * superuser (ALTER ... OWNER TO a role the caller is not a member of). The
 * workers' integration suite provisions its job role with exactly these
 * statements, so the suite proves the jobs run under them.
 */
export function ownerRoleProvisioningStatements(
  roleName: string,
  password: string,
): readonly string[] {
  const role = assertRoleName(roleName, 'owner role name');
  const literal = `'${password.replaceAll("'", "''")}'`;
  return [
    `CREATE ROLE ${role} LOGIN PASSWORD ${literal} NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`,
    `GRANT USAGE, CREATE ON SCHEMA public TO ${role}`,
    `DO $$
DECLARE
  r record;
BEGIN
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
    EXECUTE format('ALTER %s %s OWNER TO ${role}',
      CASE r.relkind
        WHEN 'S' THEN 'SEQUENCE'
        WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW'
        ELSE 'TABLE'
      END,
      r.obj);
  END LOOP;

  FOR r IN
    SELECT p.oid::regprocedure AS obj
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER ROUTINE %s OWNER TO ${role}', r.obj);
  END LOOP;

  FOR r IN
    SELECT t.oid::regtype AS obj
    FROM pg_catalog.pg_type t
    WHERE t.typnamespace = 'public'::regnamespace
      AND t.typtype IN ('e', 'd')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO ${role}', r.obj);
  END LOOP;
END$$`,
  ];
}

/**
 * Default privileges so tables and sequences the owner creates later (new
 * migrations, the partitions the workers roll over) are usable by the
 * application role without a manual GRANT. Run as a superuser or as the
 * owner. Mirrors step A2 of docs/runbooks/database-roles.md.
 */
export function appDefaultPrivilegeStatements(
  ownerRoleName: string,
  appRoleName: string,
): readonly string[] {
  const owner = assertRoleName(ownerRoleName, 'owner role name');
  const app = assertRoleName(appRoleName, 'application role name');
  return [
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${app}`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${app}`,
  ];
}
