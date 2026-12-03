// Vitest globalSetup for apps/workers integration tests. Boots one
// Postgres+PostGIS testcontainer and one Redis 7 testcontainer (shared
// across every test file via singleFork) and exposes them through
// TEST_DATABASE_URL and REDIS_TEST_URL. Mirrors apps/api/test/global-setup.ts.
//
// TEST_EXTERNAL_PG_ADMIN_URL (read inside setupTestDb) and
// TEST_EXTERNAL_REDIS_URL let hosts without a container runtime point the
// suite at locally running servers. CI never sets either.
import { setupTestDb, type TestDatabase } from '@dankdash/db/testing';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';

let testDb: TestDatabase | undefined;
let redis: StartedTestContainer | undefined;

export default async function (): Promise<() => Promise<void>> {
  const externalRedis = process.env['TEST_EXTERNAL_REDIS_URL'];
  const useExternalRedis = externalRedis !== undefined && externalRedis !== '';
  const [db, redisContainer] = await Promise.all([
    setupTestDb(),
    useExternalRedis
      ? Promise.resolve(undefined)
      : new GenericContainer('redis:7-alpine')
          .withExposedPorts(6379)
          .withStartupTimeout(60_000)
          .start(),
  ]);
  testDb = db;
  redis = redisContainer;
  process.env['TEST_DATABASE_URL'] = db.connectionString;
  process.env['REDIS_TEST_URL'] =
    redisContainer === undefined
      ? (externalRedis ?? '')
      : `redis://${redisContainer.getHost()}:${String(redisContainer.getMappedPort(6379))}`;
  return async () => {
    await Promise.all([
      testDb !== undefined ? testDb.stop() : Promise.resolve(),
      redis !== undefined ? redis.stop() : Promise.resolve(),
    ]);
    testDb = undefined;
    redis = undefined;
  };
}
