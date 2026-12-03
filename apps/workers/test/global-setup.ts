// Vitest globalSetup for apps/workers integration tests. Boots one
// Postgres+PostGIS testcontainer (shared across every test file via
// singleFork) and exposes the connection string through
// TEST_DATABASE_URL. Mirrors apps/api/test/global-setup.ts.
//
// Unit tests colocated with source never touch TEST_DATABASE_URL, so
// they pay zero container-boot cost.
import { setupTestDb, type TestDatabase } from '@dankdash/db/testing';

let testDb: TestDatabase | undefined;

export default async function (): Promise<() => Promise<void>> {
  testDb = await setupTestDb();
  process.env['TEST_DATABASE_URL'] = testDb.connectionString;
  // Production role layout (docs/runbooks/database-roles.md): the owner
  // role takes every schema object (NOSUPERUSER NOBYPASSRLS, so FORCEd RLS
  // binds it) and is what job code under test connects as, with the
  // workers' `system` context (test/integration/job-pool.ts). The app role
  // is created after it so it gets the runbook's default privileges on
  // objects the owner creates later (rolled-over partitions).
  const ownerRole = await testDb.createOwnerRole();
  process.env['TEST_OWNER_DATABASE_URL'] = ownerRole.connectionString;
  const appRole = await testDb.createAppRole();
  process.env['TEST_APP_DATABASE_URL'] = appRole.connectionString;
  return async () => {
    if (testDb !== undefined) {
      await testDb.stop();
      testDb = undefined;
    }
  };
}
