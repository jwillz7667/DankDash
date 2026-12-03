/**
 * Drizzle infrastructure module.
 *
 * Owns the lifecycle of a single Postgres connection pool for the whole API
 * process. Exposes two injection tokens:
 *
 *   DRIZZLE_POOL — the Pool instance (includes the typed `db`, raw `sql`,
 *                   and `timed()` helper).
 *   DRIZZLE_DB   — the typed Database object, the most common dependency
 *                   for repositories and services.
 *
 * The module is `@Global()` so feature modules don't have to re-declare the
 * provider; it boots once at app init and tears down on SIGTERM through
 * `app.enableShutdownHooks()`.
 *
 * The factory re-validates env via `loadEnv()` rather than narrowing
 * `ConfigService` results manually — loadEnv is fast, idempotent, and is
 * the single source of truth for the typed Env shape.
 *
 * Row-level security (migration 0035, audit M-2):
 *   - The pool's sessions default to `app.rls_context=system`. Guards,
 *     admin and public routes, non-http contexts and non-request work
 *     (listeners started outside a request, timers) run there, protected by
 *     the app-layer checks alone. This is a deliberate choice, not fail
 *     closed: see "What RLS covers" in docs/runbooks/database-roles.md.
 *   - `DbRlsScopeInterceptor` (registered here as a global interceptor so
 *     every app instance, production or test, carries it) narrows each
 *     request: vendor routes to their dispensary, other authenticated
 *     principals to their own cart. `DRIZZLE_DB` is scope-aware, so every
 *     query the request issues runs under that scope with `SET LOCAL`.
 *   - Boot refuses an RLS-bypassing database role (SUPERUSER / BYPASSRLS)
 *     in production and staging, and warns elsewhere.
 */
import { loadEnv } from '@dankdash/config';
import { createPoolFromEnv, verifyDatabaseRole, type Database, type Pool } from '@dankdash/db';
import {
  Global,
  Inject,
  Injectable,
  Module,
  type OnApplicationShutdown,
  type FactoryProvider,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { DbRlsScopeInterceptor } from '../common/interceptors/db-rls-scope.interceptor.js';
import { resolveLogger } from './logger.js';

export const DRIZZLE_POOL = Symbol.for('DRIZZLE_POOL');
export const DRIZZLE_DB = Symbol.for('DRIZZLE_DB');

const poolProvider: FactoryProvider<Pool> = {
  provide: DRIZZLE_POOL,
  inject: [],
  useFactory: async (): Promise<Pool> => {
    const env = loadEnv();
    const logger = resolveLogger(env);
    const pool = createPoolFromEnv(env, logger, { rlsContext: 'system' });
    try {
      await verifyDatabaseRole(pool, {
        production: env.NODE_ENV === 'production' || env.NODE_ENV === 'staging',
        logger,
      });
    } catch (err) {
      await pool.close();
      throw err;
    }
    return pool;
  },
};

const dbProvider: FactoryProvider<Database> = {
  provide: DRIZZLE_DB,
  inject: [DRIZZLE_POOL],
  useFactory: (pool: Pool): Database => pool.db,
};

@Injectable()
class DrizzlePoolShutdown implements OnApplicationShutdown {
  constructor(@Inject(DRIZZLE_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.close();
  }
}

@Global()
@Module({
  providers: [
    poolProvider,
    dbProvider,
    DrizzlePoolShutdown,
    { provide: APP_INTERCEPTOR, useClass: DbRlsScopeInterceptor },
  ],
  exports: [DRIZZLE_POOL, DRIZZLE_DB],
})
export class DrizzleModule {}
