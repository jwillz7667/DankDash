/**
 * TTL sweeper: hard-deletes rows whose `expires_at` has passed (audit M-12).
 *
 *   - carts                  (4h sliding TTL; `cart_items` cascade). The API
 *                            already treats an expired cart as dead (410 on
 *                            every cart route, never reused or touched);
 *                            this removes the rows so stale lines and stale
 *                            snapshotted prices are gone for good.
 *   - sessions               (refresh-token rows past their expiry)
 *   - password_reset_tokens  (single-use codes past their expiry)
 *
 * Each table is swept independently: a failure on one is logged with its
 * table name and counted, and the others still run. Every DELETE is a pure
 * range predicate on `expires_at`, so a re-run is a no-op and overlapping
 * runs cannot corrupt anything.
 */
import { type Logger } from '@dankdash/config';
import {
  type CartsRepository,
  type PasswordResetTokensRepository,
  type SessionsRepository,
} from '@dankdash/db';

export interface TtlSweeperJobDeps {
  readonly carts: Pick<CartsRepository, 'deleteExpired'>;
  readonly sessions: Pick<SessionsRepository, 'deleteExpired'>;
  readonly passwordResetTokens: Pick<PasswordResetTokensRepository, 'deleteExpired'>;
  readonly logger: Logger;
}

export interface TtlSweeperJobInput {
  readonly now: Date;
  readonly deps: TtlSweeperJobDeps;
}

export type TtlSweptTable = 'carts' | 'sessions' | 'password_reset_tokens';

export interface TtlSweeperJobSummary {
  /** Rows deleted per table; absent when that table's sweep failed. */
  readonly deleted: Partial<Record<TtlSweptTable, number>>;
  /** Tables whose sweep threw. */
  readonly failed: readonly TtlSweptTable[];
}

export async function runTtlSweeperJob(input: TtlSweeperJobInput): Promise<TtlSweeperJobSummary> {
  const { now, deps } = input;
  const log = deps.logger.child({ job: 'ttl_sweeper' });
  const sweeps: readonly (readonly [TtlSweptTable, (at: Date) => Promise<number>])[] = [
    ['carts', (at) => deps.carts.deleteExpired(at)],
    ['sessions', (at) => deps.sessions.deleteExpired(at)],
    ['password_reset_tokens', (at) => deps.passwordResetTokens.deleteExpired(at)],
  ];

  const deleted: Partial<Record<TtlSweptTable, number>> = {};
  const failed: TtlSweptTable[] = [];
  for (const [table, sweep] of sweeps) {
    try {
      deleted[table] = await sweep(now);
    } catch (err) {
      failed.push(table);
      log.error(
        { table, err: err instanceof Error ? err.message : 'unknown error' },
        'ttl sweep failed for table',
      );
    }
  }
  log.info({ horizon: now.toISOString(), deleted, failed }, 'ttl sweep completed');
  return { deleted, failed };
}
