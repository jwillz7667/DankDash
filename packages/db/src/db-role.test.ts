import { describe, expect, it } from 'vitest';
import {
  appDefaultPrivilegeStatements,
  appRoleProvisioningStatements,
  assessDatabaseRole,
  DatabaseRoleUnsafeError,
  ownerRoleProvisioningStatements,
  type DatabaseRoleFacts,
} from './db-role.js';

const SAFE: DatabaseRoleFacts = {
  roleName: 'dankdash_app',
  superuser: false,
  bypassRls: false,
  ownsTenantTables: false,
};

describe('assessDatabaseRole', () => {
  it('accepts a plain application role silently', () => {
    expect(assessDatabaseRole(SAFE, { production: true })).toEqual([]);
  });

  it.each([
    ['SUPERUSER', { ...SAFE, superuser: true }],
    ['BYPASSRLS', { ...SAFE, bypassRls: true }],
  ])('refuses a %s role in production', (reason, facts) => {
    let thrown: unknown;
    try {
      assessDatabaseRole(facts, { production: true });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(DatabaseRoleUnsafeError);
    expect((thrown as DatabaseRoleUnsafeError).details).toEqual({ role: 'dankdash_app', reason });
    expect((thrown as DatabaseRoleUnsafeError).code).toBe('DATABASE_ROLE_UNSAFE');
  });

  it('only warns about an RLS-bypassing role outside production', () => {
    const warnings = assessDatabaseRole({ ...SAFE, superuser: true }, { production: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/SUPERUSER/u);
  });

  it('warns when the role owns the tenant tables unless the process runs DDL', () => {
    const owner = { ...SAFE, ownsTenantTables: true };
    expect(assessDatabaseRole(owner, { production: true })).toHaveLength(1);
    expect(assessDatabaseRole(owner, { production: true, allowTableOwner: true })).toEqual([]);
  });
});

describe('appRoleProvisioningStatements', () => {
  it('creates a non-superuser, non-bypass, DML-only role', () => {
    const statements = appRoleProvisioningStatements('dankdash_app', "pa'ss");
    expect(statements[0]).toBe(
      `CREATE ROLE "dankdash_app" LOGIN PASSWORD 'pa''ss' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`,
    );
    const joined = statements.join('\n');
    expect(joined).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES');
    expect(joined).not.toMatch(/TRUNCATE|OWNER|ALL PRIVILEGES/u);
    expect(joined).toContain(
      'REVOKE INSERT, UPDATE, DELETE ON TABLE public.dankdash_schema_migrations',
    );
  });

  it.each([['Dankdash'], ['app"; DROP ROLE postgres; --'], [''], ['9app']])(
    'rejects an unsafe role name %s',
    (name) => {
      expect(() => appRoleProvisioningStatements(name, 'x')).toThrow(DatabaseRoleUnsafeError);
    },
  );
});

describe('ownerRoleProvisioningStatements', () => {
  it('creates a non-superuser, non-bypass owner and hands it the schema objects', () => {
    const statements = ownerRoleProvisioningStatements('dankdash_owner', "o'wn");
    expect(statements[0]).toBe(
      `CREATE ROLE "dankdash_owner" LOGIN PASSWORD 'o''wn' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`,
    );
    expect(statements[1]).toBe('GRANT USAGE, CREATE ON SCHEMA public TO "dankdash_owner"');
    const transfer = statements[2] ?? '';
    expect(transfer).toContain(`'ALTER %s %s OWNER TO "dankdash_owner"'`);
    expect(transfer).toContain(`'ALTER ROUTINE %s OWNER TO "dankdash_owner"'`);
    expect(transfer).toContain(`'ALTER TYPE %s OWNER TO "dankdash_owner"'`);
    // Extension members (PostGIS) are never reassigned.
    expect(transfer.match(/d\.deptype = 'e'/gu)).toHaveLength(3);
  });

  it('rejects an unsafe role name', () => {
    expect(() => ownerRoleProvisioningStatements('owner"; --', 'x')).toThrow(
      DatabaseRoleUnsafeError,
    );
  });
});

describe('appDefaultPrivilegeStatements', () => {
  it('grants DML on future owner-created tables and sequences to the app role', () => {
    expect(appDefaultPrivilegeStatements('dankdash_owner', 'dankdash_app')).toEqual([
      'ALTER DEFAULT PRIVILEGES FOR ROLE "dankdash_owner" IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "dankdash_app"',
      'ALTER DEFAULT PRIVILEGES FOR ROLE "dankdash_owner" IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "dankdash_app"',
    ]);
  });

  it.each([
    ['Owner', 'dankdash_app'],
    ['dankdash_owner', 'app; DROP'],
  ])('rejects unsafe role names %s / %s', (owner, app) => {
    expect(() => appDefaultPrivilegeStatements(owner, app)).toThrow(DatabaseRoleUnsafeError);
  });
});
