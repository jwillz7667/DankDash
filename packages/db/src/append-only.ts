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
 * Run a raw TRUNCATE statement (postgres-js handle) inside a transaction that
 * opts in to truncating append-only tables. Test harnesses only.
 */
export async function truncateIncludingAppendOnly(sql: Sql, statement: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx.unsafe(ALLOW_SQL);
    await tx.unsafe(statement);
  });
}

/**
 * Drizzle-handle variant used by the seed. When `db` is already a
 * transaction the nested `transaction` call becomes a savepoint and the
 * transaction-local setting still applies.
 */
export async function truncateIncludingAppendOnlyDb(
  db: Database,
  statement: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(drizzleSql.raw(ALLOW_SQL));
    await tx.execute(drizzleSql.raw(statement));
  });
}
