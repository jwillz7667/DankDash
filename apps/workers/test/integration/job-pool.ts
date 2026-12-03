/**
 * Pools for the code under test in the workers integration suites.
 *
 * Production workers connect as `dankdash_owner` (NOSUPERUSER NOBYPASSRLS,
 * owner of the schema objects, bound by FORCEd row-level security) with the
 * `system` RLS context (apps/workers/src/main.ts). global-setup provisions a
 * role with exactly that layout and exposes it as TEST_OWNER_DATABASE_URL, so
 * job code that runs over `createJobPool()` sees the policies of migration
 * 0035 and the ownership the partition jobs need. Fixture setup and
 * assertions keep the superuser TEST_DATABASE_URL pool.
 */
import { createPool, type Pool, type PoolRlsContext } from '@dankdash/db';
import { pino } from 'pino';

const LOGGER = pino({ level: 'silent' });

class JobPoolEnvNotSetError extends Error {
  public override readonly name = 'JobPoolEnvNotSetError';
  constructor(variable: string) {
    super(`${variable} is not set. Did the vitest globalSetup run?`);
  }
}

function requireEnv(variable: string): string {
  const value = process.env[variable];
  if (value === undefined || value.length === 0) throw new JobPoolEnvNotSetError(variable);
  return value;
}

/** Owner-role pool, `system` context by default, exactly as main.ts wires it. */
export function createJobPool(rlsContext: PoolRlsContext = 'system'): Pool {
  return createPool({
    databaseUrl: requireEnv('TEST_OWNER_DATABASE_URL'),
    logger: LOGGER,
    maxConnections: 4,
    prepare: false,
    slowQueryThresholdMs: 10_000,
    rlsContext,
  });
}

/** Name of the request-serving app role global-setup created. */
export function appRoleName(): string {
  return new URL(requireEnv('TEST_APP_DATABASE_URL')).username;
}
