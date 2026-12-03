/**
 * Migration runner ordering guarantees (audit Data L5).
 *
 *   - A pending migration whose idx sorts below the highest applied idx is
 *     refused unless `allowOutOfOrder` is set.
 *   - Rollback undoes the most recently applied migration (applied_at), not
 *     the highest idx.
 *   - Applied rows missing from `_journal.json` are reported by
 *     `runMigrations` (logged) and `getMigrationStatus` (`orphaned`).
 *
 * Runs against its own empty database with a throwaway migrations dir so the
 * real schema's migrations table is never touched.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pino, type Logger } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  getMigrationStatus,
  MigrationOutOfOrderError,
  rollbackLastMigration,
  runMigrations,
} from '../../src/migrate.js';
import { setupTestDb, type TestDatabase } from '../../src/testing/postgres-container.js';

interface LogLine {
  readonly level: number;
  readonly msg: string;
  readonly orphaned?: readonly { readonly idx: number; readonly tag: string }[];
}

function capturingLogger(): { readonly logger: Logger; readonly lines: LogLine[] } {
  const lines: LogLine[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback): void {
      lines.push(JSON.parse(chunk.toString('utf8')) as LogLine);
      callback();
    },
  });
  return { logger: pino({ level: 'debug' }, stream), lines };
}

async function writeJournal(dir: string, entries: readonly { idx: number; tag: string }[]) {
  await writeFile(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: entries.map((e) => ({
        idx: e.idx,
        version: '7',
        when: 1_700_000_000_000 + e.idx,
        tag: e.tag,
        breakpoints: false,
      })),
    }),
  );
}

async function writeMigration(dir: string, tag: string, table: string): Promise<void> {
  await writeFile(join(dir, `${tag}.sql`), `CREATE TABLE ${table} (id integer);`);
  await writeFile(join(dir, `${tag}.down.sql`), `DROP TABLE ${table};`);
}

async function tableExists(testDb: TestDatabase, table: string): Promise<boolean> {
  const rows = await testDb.sql<{ present: boolean }[]>`
    SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS present
  `;
  return rows[0]?.present ?? false;
}

describe('migration runner ordering (Data L5)', () => {
  let testDb: TestDatabase;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dankdash-migrate-'));
    await mkdir(join(dir, 'meta'));
    await writeMigration(dir, '0000_alpha', 'l5_alpha');
    await writeMigration(dir, '0001_beta', 'l5_beta');
    await writeMigration(dir, '0002_gamma', 'l5_gamma');
    testDb = await setupTestDb({ applyMigrations: false, migrationsDir: dir });
  });

  afterAll(async () => {
    await testDb.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses a pending idx below the highest applied idx unless allowed', async () => {
    const { logger } = capturingLogger();
    const databaseUrl = testDb.connectionString;
    await writeJournal(dir, [
      { idx: 0, tag: '0000_alpha' },
      { idx: 2, tag: '0002_gamma' },
    ]);
    const first = await runMigrations({ databaseUrl, migrationsDir: dir, logger });
    expect(first.map((m) => m.tag)).toEqual(['0000_alpha', '0002_gamma']);

    await writeJournal(dir, [
      { idx: 0, tag: '0000_alpha' },
      { idx: 1, tag: '0001_beta' },
      { idx: 2, tag: '0002_gamma' },
    ]);
    const refused = runMigrations({ databaseUrl, migrationsDir: dir, logger });
    await expect(refused).rejects.toBeInstanceOf(MigrationOutOfOrderError);
    await expect(runMigrations({ databaseUrl, migrationsDir: dir, logger })).rejects.toMatchObject({
      code: 'MIGRATION_OUT_OF_ORDER',
      statusCode: 500,
    });
    expect(await tableExists(testDb, 'l5_beta')).toBe(false);

    const allowed = await runMigrations({
      databaseUrl,
      migrationsDir: dir,
      logger,
      allowOutOfOrder: true,
    });
    expect(allowed.map((m) => m.tag)).toEqual(['0001_beta']);
    expect(await tableExists(testDb, 'l5_beta')).toBe(true);
  });

  it('rolls back the most recently applied migration, not the highest idx', async () => {
    const { logger } = capturingLogger();
    const reverted = await rollbackLastMigration({
      databaseUrl: testDb.connectionString,
      migrationsDir: dir,
      logger,
    });
    expect(reverted?.tag).toBe('0001_beta');
    expect(await tableExists(testDb, 'l5_beta')).toBe(false);
    expect(await tableExists(testDb, 'l5_gamma')).toBe(true);
  });

  it('reports applied migrations that are missing from the journal', async () => {
    const { logger, lines } = capturingLogger();
    const databaseUrl = testDb.connectionString;
    await writeJournal(dir, [{ idx: 0, tag: '0000_alpha' }]);

    const applied = await runMigrations({ databaseUrl, migrationsDir: dir, logger });
    expect(applied).toEqual([]);
    const report = lines.find((l) => l.msg.startsWith('migration.applied_not_in_journal'));
    expect(report?.level).toBe(50);
    expect(report?.orphaned).toEqual([{ idx: 2, tag: '0002_gamma' }]);

    const status = await getMigrationStatus({ databaseUrl, migrationsDir: dir });
    expect(status.map((s) => [s.tag, s.state])).toEqual([
      ['0000_alpha', 'applied'],
      ['0002_gamma', 'orphaned'],
    ]);
    expect(status[1]?.fileSha256).toBeNull();
  });
});
