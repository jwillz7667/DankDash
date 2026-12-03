/**
 * Testcontainers harness for integration tests that need a real Postgres +
 * PostGIS instance. Co-located with the schema and migration runner so any
 * package can do `import { setupTestDb } from '@dankdash/db/testing'`.
 *
 * Boot order:
 *   1. Start `postgis/postgis:16-3.4` (or override via TEST_POSTGRES_IMAGE).
 *   2. Wait for `pg_isready`.
 *   3. Enable required extensions (postgis, pg_trgm, pgcrypto, citext,
 *      uuid-ossp, btree_gin) — testcontainers fresh images don't run the
 *      docker-compose initdb scripts.
 *   4. Apply Drizzle migrations from `packages/db/src/migrations`.
 *
 * Boot is slow (~10–15s cold) so tests should share a single TestDatabase per
 * suite — the test runner spins one up in `beforeAll` and tears it down in
 * `afterAll`. For per-test isolation, wrap each test in `withTransaction`
 * from @dankdash/test-utils.
 */
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { pino, type Logger } from 'pino';
import { truncateIncludingAppendOnly } from '../append-only.js';
import { createPool, type Pool } from '../client.js';
import {
  appDefaultPrivilegeStatements,
  appRoleProvisioningStatements,
  ownerRoleProvisioningStatements,
} from '../db-role.js';
import { runMigrations } from '../migrate.js';

const DEFAULT_IMAGE = 'postgis/postgis:16-3.4';
const REQUIRED_EXTENSIONS = [
  'postgis',
  'pg_trgm',
  'pgcrypto',
  'citext',
  'uuid-ossp',
  'btree_gin',
] as const;

export interface SetupTestDbOptions {
  /** Override the container image. Defaults to `postgis/postgis:16-3.4`. */
  readonly image?: string;
  /**
   * Override the migrations directory. Defaults to the bundled @dankdash/db
   * migrations dir resolved relative to this file.
   */
  readonly migrationsDir?: string;
  /**
   * Optional logger. Defaults to a silent pino instance (level: 'silent') so
   * test output stays clean.
   */
  readonly logger?: Logger;
  /**
   * Whether to apply migrations after the container is ready. Default true.
   * Set false if a test wants to start from a totally empty database.
   */
  readonly applyMigrations?: boolean;
}

export interface TestDatabase {
  /** The Drizzle database instance — primary handle for repositories. */
  readonly db: Pool['db'];
  /** Raw postgres-js Sql for ad-hoc SQL (extension setup, truncation, etc). */
  readonly sql: Pool['sql'];
  /** Full pool with `close` and `timed`. */
  readonly pool: Pool;
  /** Resolved connection string for libraries that want it directly. */
  readonly connectionString: string;
  /** Re-apply migrations against the current container. */
  readonly applyMigrations: () => Promise<void>;
  /**
   * Truncate every application table while preserving the schema. Useful
   * between suites that share a container but want a clean slate without
   * paying the container-boot cost again.
   */
  readonly truncateAll: () => Promise<void>;
  /**
   * Create a LOGIN role with exactly the production `dankdash_app`
   * privileges (NOSUPERUSER NOBYPASSRLS, DML only, not the table owner) and
   * return a connection string for it. Queries over that connection are
   * subject to every row-level-security policy, unlike the superuser `pool`
   * above. The role is dropped by `stop()`.
   */
  readonly createAppRole: () => Promise<AppRoleConnection>;
  /**
   * Create a LOGIN role with the production `dankdash_owner` layout
   * (NOSUPERUSER NOBYPASSRLS) and transfer every application object in
   * `public` to it, exactly as docs/runbooks/database-roles.md step A1 does.
   * FORCEd row-level security binds it; it keeps the DDL rights the workers'
   * partition jobs need. App roles created afterwards get the runbook's
   * default privileges on objects this role creates later. Ownership goes
   * back to the connecting superuser on `stop()`, and the role is dropped.
   */
  readonly createOwnerRole: () => Promise<AppRoleConnection>;
  /** Tear down: close the pool, then stop and remove the container. */
  readonly stop: () => Promise<void>;
}

export interface AppRoleConnection {
  readonly roleName: string;
  readonly connectionString: string;
}

function silentLogger(): Logger {
  return pino({ level: 'silent' });
}

async function enableExtensions(pool: Pool): Promise<void> {
  for (const ext of REQUIRED_EXTENSIONS) {
    await pool.sql.unsafe(`CREATE EXTENSION IF NOT EXISTS "${ext}";`);
  }
}

function resolveMigrationsDir(override: string | undefined): string {
  if (override !== undefined) return override;
  // From dist/testing/postgres-container.js (or src/testing/postgres-container.ts
  // when running via tsx), walk one level up to packages/db/{dist,src} and
  // hop to ./migrations. We deliberately keep migration SQL out of the build
  // copy step's path computation here — runtime callers pass `dist/migrations`
  // when invoked from a built consumer; this default targets in-repo testing.
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', 'migrations');
}

/**
 * Opt-in escape hatch for hosts without a container runtime (remote dev
 * sandboxes, some CI runners). When `TEST_EXTERNAL_PG_ADMIN_URL` points at a
 * reachable Postgres 16 server with PostGIS installed, each `setupTestDb()`
 * call creates a uniquely named throwaway database on that server, migrates
 * it, and drops it on `stop()`. Isolation matches the container path (one
 * fresh database per call); only the server process is shared. CI never sets
 * the variable, so the default stays fully hermetic via testcontainers.
 */
const EXTERNAL_ADMIN_URL_ENV = 'TEST_EXTERNAL_PG_ADMIN_URL';

interface ProvisionedServer {
  readonly connectionString: string;
  readonly dispose: () => Promise<void>;
}

async function provisionExternalDatabase(
  adminUrl: string,
  logger: Logger,
): Promise<ProvisionedServer> {
  const admin = createPool({
    databaseUrl: adminUrl,
    logger,
    maxConnections: 1,
    prepare: false,
    slowQueryThresholdMs: 10_000,
  });
  const name = `dankdash_test_${randomBytes(6).toString('hex')}`;
  try {
    // `name` is generated locally from hex bytes, so it is a safe identifier.
    await admin.sql.unsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.close();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    connectionString: url.toString(),
    dispose: async () => {
      const cleanup = createPool({
        databaseUrl: adminUrl,
        logger,
        maxConnections: 1,
        prepare: false,
        slowQueryThresholdMs: 10_000,
      });
      try {
        await cleanup.sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await cleanup.close();
      }
    },
  };
}

async function provisionContainer(image: string): Promise<ProvisionedServer> {
  const container = await new PostgreSqlContainer(image)
    .withUsername('test')
    .withPassword('test')
    .withDatabase('test')
    // `prepare: false` on the client; on the server side we disable JIT to
    // make small queries faster and more predictable in tests.
    .withCommand(['postgres', '-c', 'jit=off', '-c', 'fsync=off', '-c', 'synchronous_commit=off'])
    .start();
  return {
    connectionString: container.getConnectionUri(),
    dispose: () => stopContainer(container),
  };
}

export async function setupTestDb(opts: SetupTestDbOptions = {}): Promise<TestDatabase> {
  const image = opts.image ?? DEFAULT_IMAGE;
  const logger = opts.logger ?? silentLogger();
  const shouldMigrate = opts.applyMigrations ?? true;

  const externalAdminUrl = process.env[EXTERNAL_ADMIN_URL_ENV];
  const server =
    externalAdminUrl !== undefined && externalAdminUrl !== ''
      ? await provisionExternalDatabase(externalAdminUrl, logger)
      : await provisionContainer(image);
  const connectionString = server.connectionString;

  // Pool with prepare:false so transaction-rollback isolation works cleanly
  // (prepared statements survive ROLLBACK and confuse test ordering).
  const pool = createPool({
    databaseUrl: connectionString,
    logger,
    maxConnections: 4,
    prepare: false,
    slowQueryThresholdMs: 10_000,
  });

  await enableExtensions(pool);

  const migrationsDir = resolveMigrationsDir(opts.migrationsDir);

  async function applyMigrations(): Promise<void> {
    await runMigrations({ databaseUrl: connectionString, migrationsDir, logger });
  }

  if (shouldMigrate) {
    await applyMigrations();
  }

  async function truncateAll(): Promise<void> {
    const rows = await pool.sql<{ tablename: string }[]>`
      SELECT tablename
      FROM pg_catalog.pg_tables
      WHERE schemaname = 'public'
        AND tablename NOT LIKE '_drizzle_%'
        AND tablename NOT LIKE 'order_events_%'
        AND tablename NOT LIKE 'driver_location_history_%'
        AND tablename NOT LIKE 'notifications_%'
        AND tablename NOT LIKE 'audit_log_%'
    `;
    if (rows.length === 0) return;
    const idents = rows.map((r) => `"public"."${r.tablename}"`).join(', ');
    await truncateIncludingAppendOnly(
      pool.sql,
      `TRUNCATE TABLE ${idents} RESTART IDENTITY CASCADE;`,
    );
  }

  const appRoles: string[] = [];
  const ownerRoles: string[] = [];

  function roleUrl(roleName: string, password: string): string {
    const url = new URL(connectionString);
    url.username = roleName;
    url.password = password;
    return url.toString();
  }

  async function createAppRole(): Promise<AppRoleConnection> {
    // Roles are cluster-wide and the external-server mode shares one server
    // between concurrent runs, so the name is unique per call.
    const roleName = `dankdash_app_${randomBytes(6).toString('hex')}`;
    const password = randomBytes(18).toString('hex');
    for (const statement of appRoleProvisioningStatements(roleName, password)) {
      await pool.sql.unsafe(statement);
    }
    appRoles.push(roleName);
    for (const owner of ownerRoles) {
      for (const statement of appDefaultPrivilegeStatements(owner, roleName)) {
        await pool.sql.unsafe(statement);
      }
    }
    return { roleName, connectionString: roleUrl(roleName, password) };
  }

  async function createOwnerRole(): Promise<AppRoleConnection> {
    const roleName = `dankdash_owner_${randomBytes(6).toString('hex')}`;
    const password = randomBytes(18).toString('hex');
    for (const statement of ownerRoleProvisioningStatements(roleName, password)) {
      await pool.sql.unsafe(statement);
    }
    ownerRoles.push(roleName);
    return { roleName, connectionString: roleUrl(roleName, password) };
  }

  async function dropAppRoles(): Promise<void> {
    for (const roleName of appRoles.splice(0)) {
      // DROP OWNED revokes the role's grants in this database; with no
      // remaining dependencies the cluster-wide DROP ROLE then succeeds.
      await pool.sql.unsafe(`DROP OWNED BY "${roleName}"`);
      await pool.sql.unsafe(`DROP ROLE IF EXISTS "${roleName}"`);
    }
    for (const roleName of ownerRoles.splice(0)) {
      // Hand the schema back to the connecting superuser first so DROP
      // OWNED only clears grants and default privileges, never the tables.
      await pool.sql.unsafe(`REASSIGN OWNED BY "${roleName}" TO CURRENT_USER`);
      await pool.sql.unsafe(`DROP OWNED BY "${roleName}"`);
      await pool.sql.unsafe(`DROP ROLE IF EXISTS "${roleName}"`);
    }
  }

  async function stop(): Promise<void> {
    try {
      await dropAppRoles();
    } finally {
      try {
        await pool.close();
      } finally {
        await server.dispose();
      }
    }
  }

  return {
    db: pool.db,
    sql: pool.sql,
    pool,
    connectionString,
    applyMigrations,
    truncateAll,
    createAppRole,
    createOwnerRole,
    stop,
  };
}

async function stopContainer(container: StartedPostgreSqlContainer): Promise<void> {
  await container.stop({ remove: true, removeVolumes: true });
}
