/**
 * Migration 0034 part 1 (audit L-2): append-only tables reject TRUNCATE on
 * the parent AND on every partition, unless the transaction opts in via the
 * seed/test escape hatch. UPDATE/DELETE stay blocked regardless.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  PartitionsRepository,
  truncateIncludingAppendOnly,
  truncateIncludingAppendOnlyDb,
} from '../../src/index.js';
import { getPool, seedDefault } from '../setup.js';

const APPEND_ONLY = ['order_events', 'order_status_history', 'audit_log', 'ledger_entries'];

describe('append-only TRUNCATE guard', () => {
  beforeAll(async () => {
    await seedDefault();
  }, 60_000);

  it.each(APPEND_ONLY)('rejects TRUNCATE %s', async (table) => {
    const pool = getPool();
    // CASCADE: ledger_entries is the target of payout_ledger_allocations'
    // FK (0031), and a plain TRUNCATE would fail on that FK before the guard
    // trigger ran. CASCADE gets past the FK check so the guard is what refuses.
    await expect(pool.sql.unsafe(`TRUNCATE TABLE "${table}" CASCADE`)).rejects.toThrow(
      /append-only; TRUNCATE is not permitted/,
    );
  });

  it('rejects TRUNCATE of a child partition directly', async () => {
    const pool = getPool();
    const [child] = await pool.sql<{ name: string }[]>`
      SELECT inhrelid::regclass::text AS name
      FROM pg_inherits WHERE inhparent = 'order_events'::regclass
      LIMIT 1
    `;
    expect(child).toBeDefined();
    await expect(pool.sql.unsafe(`TRUNCATE TABLE ${child!.name}`)).rejects.toThrow(
      /append-only; TRUNCATE is not permitted/,
    );
  });

  it('rejects a CASCADE truncate that reaches an append-only table', async () => {
    const pool = getPool();
    await expect(pool.sql.unsafe('TRUNCATE TABLE orders CASCADE')).rejects.toThrow(
      /append-only; TRUNCATE is not permitted/,
    );
  });

  it('does not let the escape hatch leak outside its transaction', async () => {
    const pool = getPool();
    await truncateIncludingAppendOnly(pool.sql, 'TRUNCATE TABLE audit_log');
    await expect(pool.sql.unsafe('TRUNCATE TABLE audit_log')).rejects.toThrow(/append-only/);
  });

  it('closes the escape hatch when called inside an outer transaction', async () => {
    const pool = getPool();
    const settingAfter = await pool.db.transaction(async (outer) => {
      // Nested: the helper's transaction becomes a SAVEPOINT of `outer`.
      await truncateIncludingAppendOnlyDb(outer, 'TRUNCATE TABLE audit_log');
      const rows = await outer.execute<{ v: string | null }>(
        sql`SELECT current_setting('dankdash.allow_append_only_truncate', true) AS v`,
      );
      // A later TRUNCATE in the same outer transaction is still refused
      // (drizzle wraps the driver error; the guard's message is the cause).
      const refused = await outer
        .transaction(async (sp) => {
          await sp.execute(sql.raw('TRUNCATE TABLE audit_log'));
        })
        .then(
          () => null,
          (err: unknown) => err,
        );
      const cause = refused instanceof Error ? refused.cause : undefined;
      expect(cause instanceof Error ? cause.message : String(refused)).toMatch(/append-only/);
      return rows[0]?.v ?? null;
    });
    expect(settingAfter).not.toBe('on');
  });

  it('attaches the guard to partitions created by a later rollover', async () => {
    const pool = getPool();
    // Simulate a partition created outside the guarded path (as the monthly
    // rollover SQL function does), then run the repository rollover.
    await pool.sql.unsafe(
      `CREATE TABLE IF NOT EXISTS audit_log_2099_01 PARTITION OF audit_log
         FOR VALUES FROM ('2099-01-01') TO ('2099-02-01')`,
    );
    await expect(pool.sql.unsafe('TRUNCATE TABLE audit_log_2099_01')).resolves.toBeDefined();

    await new PartitionsRepository(pool.db).rolloverMonthlyPartitions();

    await expect(pool.sql.unsafe('TRUNCATE TABLE audit_log_2099_01')).rejects.toThrow(
      /append-only/,
    );
    await pool.sql.unsafe('DROP TABLE audit_log_2099_01');
  });

  it('guards partitions when the rollover SQL function is called directly', async () => {
    const pool = getPool();
    // Drop the furthest look-ahead month (empty) so the raw rollover has to
    // create it again, as a manual `SELECT` from a runbook would.
    const [horizon] = await pool.sql<{ name: string }[]>`
      SELECT 'order_events_' || to_char(date_trunc('month', now()) + interval '3 months', 'YYYY_MM')
        AS name
    `;
    const name = horizon!.name;
    const [rows] = await pool.sql.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${name}`);
    expect(rows?.n).toBe(0);
    await pool.sql.unsafe(`DROP TABLE ${name}`);

    await pool.sql`SELECT dankdash_rollover_monthly_partitions()`;

    const [exists] = await pool.sql<{ ok: boolean }[]>`
      SELECT to_regclass(${name}) IS NOT NULL AS ok
    `;
    expect(exists!.ok).toBe(true);
    await expect(pool.sql.unsafe(`TRUNCATE TABLE ${name}`)).rejects.toThrow(/append-only/);
  });
});
