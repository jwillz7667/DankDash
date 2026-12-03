/**
 * Append-only TRUNCATE guard escape hatch (migration 0034, audit L-2).
 *
 * `order_events`, `order_status_history`, `audit_log` and `ledger_entries`
 * (and every partition of them) carry a BEFORE TRUNCATE trigger that raises
 * unless the current transaction has set
 * `dankdash.allow_append_only_truncate = 'on'` (transaction-local). Only the
 * dev/test seed and the integration-test harnesses may opt in, and they go
 * through these helpers so the opt-in is greppable in one place.
 */
import { sql as drizzleSql } from 'drizzle-orm';
import { type Sql } from 'postgres';
import { type Database } from './client.js';

export const APPEND_ONLY_TRUNCATE_GUC = 'dankdash.allow_append_only_truncate';

const ALLOW_SQL = `SELECT set_config('${APPEND_ONLY_TRUNCATE_GUC}', 'on', true)`;
/**
 * Switch the escape hatch back off after the statement. Needed when the
 * helper runs inside an outer transaction: the nested `transaction` call is
 * then a SAVEPOINT, and a transaction-local `set_config` survives RELEASE
 * SAVEPOINT, so without this the hatch would stay open for the rest of the
 * caller's transaction. (On error the savepoint rolls back, which reverts
 * the setting by itself.)
 */
const RESET_SQL = `SELECT set_config('${APPEND_ONLY_TRUNCATE_GUC}', 'off', true)`;

/**
 * Run a raw TRUNCATE statement (postgres-js handle) inside a transaction that
 * opts in to truncating append-only tables. Test harnesses only.
 */
export async function truncateIncludingAppendOnly(sql: Sql, statement: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx.unsafe(ALLOW_SQL);
    await tx.unsafe(statement);
    await tx.unsafe(RESET_SQL);
  });
}

/**
 * Drizzle-handle variant used by the seed. When `db` is already a
 * transaction the nested `transaction` call becomes a savepoint; the hatch
 * is switched off again before the savepoint is released, so it covers only
 * `statement` and never the rest of the caller's transaction.
 */
export async function truncateIncludingAppendOnlyDb(
  db: Database,
  statement: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(drizzleSql.raw(ALLOW_SQL));
    await tx.execute(drizzleSql.raw(statement));
    await tx.execute(drizzleSql.raw(RESET_SQL));
  });
}
