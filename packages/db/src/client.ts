/**
 * Postgres connection pool + typed Drizzle instance.
 *
 * The pool is the single point of contact between application code and
 * Postgres. Use `createPool` for fine-grained control (tests, scripts) or
 * `createPoolFromEnv` for the standard app boot path.
 *
 * Slow-query telemetry is opt-in via the `timed()` helper. Repositories wrap
 * their queries with `timed('users.findById', () => db.select()...)`; the
 * helper warns when a single call exceeds `slowQueryThresholdMs` (default
 * 500ms, configurable via DATABASE_SLOW_QUERY_MS).
 */
import { type Env } from '@dankdash/config';
import { type Logger as DrizzleLogger } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import {
  currentRlsScope,
  RLS_CONTEXT_GUC,
  RlsScopeError,
  rlsScopeStatements,
  type PoolRlsContext,
} from './rls.js';
import * as schema from './schema/index.js';
import type { Logger } from 'pino';

export type Schema = typeof schema;
export type Database = PostgresJsDatabase<Schema>;

export interface CreatePoolOptions {
  readonly databaseUrl: string;
  readonly logger: Logger;
  readonly maxConnections?: number;
  readonly connectTimeoutSeconds?: number;
  readonly idleTimeoutSeconds?: number;
  readonly slowQueryThresholdMs?: number;
  /**
   * Disable prepared-statement caching. Required for transaction-pooling
   * proxies (pgbouncer in tx mode) and the transactional rollback strategy
   * used by integration tests.
   */
  readonly prepare?: boolean;
  /**
   * Per-statement runtime cap (ms). Postgres aborts any single query
   * that exceeds this. Set 0 to disable (workers can opt out for legitimate
   * multi-minute batch jobs). Default 30s matches migration 0006's
   * database-level default — application-layer enforcement is the
   * authoritative copy when the DB-level ALTER DATABASE is unavailable
   * (managed Postgres revokes ALTER DATABASE in some plans).
   */
  readonly statementTimeoutMs?: number;
  /**
   * How long an open transaction is allowed to sit idle (ms) before
   * Postgres terminates the session. Defends against the
   * "BEGIN; ...await something forever..." anti-pattern that pins a
   * connection. 0 disables. Default 60s.
   */
  readonly idleInTransactionTimeoutMs?: number;
  /**
   * Row-level-security context every session of this pool starts in
   * (migration 0035). `system` sets `app.rls_context=system` as a connection
   * startup parameter: the explicit opt-in for trusted processes (API default
   * outside narrower request scopes, workers, realtime, seed). The default
   * `none` leaves it unset, so the tenant policies deny every row until a
   * scope is installed with `withRlsScope`: fail closed for any process that
   * never declared what it is.
   */
  readonly rlsContext?: PoolRlsContext;
}

export interface Pool {
  /**
   * Scope-aware Drizzle handle: inside `withRlsScope(...)` every statement
   * runs in a transaction that first `SET LOCAL`s the scope's GUCs.
   */
  readonly db: Database;
  /**
   * Raw postgres-js client. NOT scope-aware: it always runs in the pool's
   * session default (`rlsContext`). Use it for infrastructure probes and
   * admin scripts only, never for tenant data.
   */
  readonly sql: Sql;
  readonly close: () => Promise<void>;
  readonly timed: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
}

const DEFAULT_MAX_CONNECTIONS = 10;
const DEFAULT_CONNECT_TIMEOUT_S = 10;
const DEFAULT_IDLE_TIMEOUT_S = 30;
const DEFAULT_SLOW_QUERY_MS = 500;
const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_IN_TXN_TIMEOUT_MS = 60_000;

class PinoDrizzleLogger implements DrizzleLogger {
  constructor(private readonly logger: Logger) {}

  logQuery(query: string, params: unknown[]): void {
    this.logger.debug({ query, params }, 'sql query');
  }
}

export function createPool(opts: CreatePoolOptions): Pool {
  const maxConnections = opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const connectTimeoutSeconds = opts.connectTimeoutSeconds ?? DEFAULT_CONNECT_TIMEOUT_S;
  const idleTimeoutSeconds = opts.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_S;
  const slowQueryThresholdMs = opts.slowQueryThresholdMs ?? DEFAULT_SLOW_QUERY_MS;
  const statementTimeoutMs = opts.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  const idleInTxnTimeoutMs = opts.idleInTransactionTimeoutMs ?? DEFAULT_IDLE_IN_TXN_TIMEOUT_MS;
  const usePrepared = opts.prepare ?? true;
  const logger = opts.logger;

  // postgres-js `connection` is the libpq-style startup parameters bag;
  // each new physical socket runs `SET <key> = <value>` once. Encoded as
  // strings because postgres-js stringifies and pg parses GUC units from
  // the literal — `'30000'` is interpreted as ms (the default unit for
  // statement_timeout / idle_in_transaction_session_timeout).
  const connection: Record<string, string> = {};
  if (statementTimeoutMs > 0) {
    connection['statement_timeout'] = String(statementTimeoutMs);
  }
  if (idleInTxnTimeoutMs > 0) {
    connection['idle_in_transaction_session_timeout'] = String(idleInTxnTimeoutMs);
  }
  if (opts.rlsContext === 'system') {
    connection[RLS_CONTEXT_GUC] = 'system';
  }

  const sql = postgres(opts.databaseUrl, {
    max: maxConnections,
    prepare: usePrepared,
    connect_timeout: connectTimeoutSeconds,
    idle_timeout: idleTimeoutSeconds,
    connection,
    onnotice: (notice) => {
      logger.debug({ notice }, 'postgres notice');
    },
  });

  const db = drizzle(scopeAwareClient(sql), { schema, logger: new PinoDrizzleLogger(logger) });

  async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = process.hrtime.bigint();
    try {
      return await fn();
    } finally {
      const elapsedMs = Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
      if (elapsedMs >= slowQueryThresholdMs) {
        logger.warn(
          { label, elapsedMs, thresholdMs: slowQueryThresholdMs },
          'slow query exceeded threshold',
        );
      } else {
        logger.debug({ label, elapsedMs }, 'query completed');
      }
    }
  }

  async function close(): Promise<void> {
    await sql.end({ timeout: 5 });
  }

  return { db, sql, close, timed };
}

export interface CreatePoolFromEnvOptions {
  /** See `CreatePoolOptions.rlsContext`. Each process states it explicitly. */
  readonly rlsContext: PoolRlsContext;
}

export function createPoolFromEnv(
  env: Env,
  logger: Logger,
  options: CreatePoolFromEnvOptions,
): Pool {
  return createPool({
    rlsContext: options.rlsContext,
    databaseUrl: env.DATABASE_URL,
    logger,
    maxConnections: env.DATABASE_POOL_SIZE,
    slowQueryThresholdMs: env.DATABASE_SLOW_QUERY_MS,
    statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
    idleInTransactionTimeoutMs: env.DATABASE_IDLE_IN_TXN_TIMEOUT_MS,
  });
}

type UnsafeArgs = Parameters<Sql['unsafe']>;

/**
 * A statement issued inside an RLS scope outside any explicit transaction.
 * It runs on a reserved connection as the pipelined sequence
 * `BEGIN; SET LOCAL ...`, the statement, `COMMIT`, so the scope GUCs are
 * transaction-local (they can never leak to the next user of the pooled
 * connection) and the extra cost is one pipelined round trip. A failing
 * statement aborts the transaction and the trailing `COMMIT` becomes a
 * rollback. Drizzle consumes the result either by awaiting it (row objects)
 * or via `.values()` (row arrays); both are lazy and memoised like a
 * postgres-js query.
 */
class ScopedStatement implements PromiseLike<unknown> {
  private rowsRun: Promise<unknown> | undefined;
  private valuesRun: Promise<unknown> | undefined;

  constructor(
    private readonly root: Sql,
    private readonly setup: string,
    private readonly args: UnsafeArgs,
  ) {}

  values(): Promise<unknown> {
    this.valuesRun ??= this.run(true);
    return this.valuesRun;
  }

  then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    this.rowsRun ??= this.run(false);
    return this.rowsRun.then(onfulfilled, onrejected);
  }

  private async run(asValues: boolean): Promise<unknown> {
    const reserved = await this.root.reserve();
    try {
      const begin = reserved.unsafe(`BEGIN; ${this.setup}`);
      const statement = reserved.unsafe(...this.args);
      const target = asValues ? statement.values() : statement;
      const commit = reserved.unsafe('COMMIT');
      // Queue all three on the reserved connection in order so they go out
      // pipelined; postgres-js runs them strictly in submission order.
      void begin.execute();
      void target.execute();
      void commit.execute();
      // allSettled, not all: the connection must not go back to the pool
      // while the trailing COMMIT is still in flight.
      const [began, result, committed] = await Promise.allSettled([begin, target, commit]);
      if (began.status === 'rejected') throw began.reason;
      if (result.status === 'rejected') throw result.reason;
      if (committed.status === 'rejected') throw committed.reason;
      return result.value;
    } finally {
      reserved.release();
    }
  }
}

/**
 * Wrap the root postgres-js client so Drizzle's two entry points honour the
 * active RLS scope (see `rls.ts`):
 *
 *   - `unsafe(query, params)`: every non-transactional statement. Outside a
 *     scope it is the plain pooled query; inside one it becomes a
 *     `ScopedStatement`.
 *   - `begin(fn)`: `db.transaction(...)`. Inside a scope the transaction
 *     opens with the scope's `SET LOCAL`s before `fn` runs; savepoints and
 *     every statement on the tx client then inherit them. `SET LOCAL` takes
 *     no snapshot, so a following `SET TRANSACTION ISOLATION LEVEL` from
 *     Drizzle's transaction config is still legal.
 *
 * Tagged-template calls on the wrapped client have no scope-aware form and
 * are refused inside a scope rather than silently running unscoped.
 */
function scopeAwareClient(root: Sql): Sql {
  function scopedUnsafe(...args: UnsafeArgs): unknown {
    const scope = currentRlsScope();
    if (scope === undefined) return root.unsafe(...args);
    return new ScopedStatement(root, rlsScopeStatements(scope), args);
  }

  function scopedBegin(...args: readonly unknown[]): unknown {
    const [first, second] = args;
    const options = typeof first === 'string' ? first : '';
    const callback = typeof first === 'function' ? first : second;
    if (typeof callback !== 'function') {
      throw new RlsScopeError('begin() requires a transaction callback');
    }
    const scope = currentRlsScope();
    if (scope === undefined) {
      return root.begin(options, (tx: TransactionSql): unknown =>
        Reflect.apply(callback, undefined, [tx]),
      );
    }
    const setup = rlsScopeStatements(scope);
    return root.begin(options, async (tx: TransactionSql) => {
      await tx.unsafe(setup);
      const result: unknown = await Reflect.apply(callback, undefined, [tx]);
      return result;
    });
  }

  return new Proxy(root, {
    get(target, prop, receiver): unknown {
      if (prop === 'unsafe') return scopedUnsafe;
      if (prop === 'begin') return scopedBegin;
      return Reflect.get(target, prop, receiver);
    },
    apply(target, thisArg, args: unknown[]): unknown {
      if (currentRlsScope() !== undefined) {
        throw new RlsScopeError(
          'tagged-template queries on the Drizzle client are not RLS-scope aware',
        );
      }
      return Reflect.apply(target, thisArg, args);
    },
  });
}
