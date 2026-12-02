import { describe, expect, it } from 'vitest';
import {
  appRoleProvisioningStatements,
  assessDatabaseRole,
  DatabaseRoleUnsafeError,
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
