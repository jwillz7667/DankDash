/**
 * Restricted-column backfill (migration 0034, audit M-17).
 *
 * Seals every legacy plaintext Restricted value into its `_enc` sibling and
 * NULLs the plaintext, in small batches, one transaction per batch.
 *
 * Idempotent: a row is selected only while its plaintext column is non-null,
 * and each UPDATE is a compare-and-set on the plaintext value it read, so
 *   - re-running after completion touches nothing;
 *   - a concurrent application write (which clears plaintext itself) or an
 *     old-version instance writing new plaintext during a rolling deploy is
 *     never clobbered — the CAS misses and the next batch re-reads the row.
 * When both plaintext and `_enc` are present, plaintext wins: only an
 * old-version instance writes plaintext after 0034, so it is the newer value.
 * The repository read path (openColumn) applies the same precedence.
 *
 * The one write an old instance can make that plaintext precedence cannot
 * see is a NULL: the previous release's account deletion
 * (`anonymizeAndSoftDelete`) NULLs `users.date_of_birth` but knows nothing of
 * `date_of_birth_enc`. The seal pass therefore also clears the sealed DOB of
 * every soft-deleted user, so a deletion handled by an old instance during
 * the rolling deploy does not leave the DOB recoverable.
 *
 * `restorePlaintext` is the inverse used before rolling 0034 back: it
 * decrypts sealed values into NULL plaintext columns (and leaves the sealed
 * column in place for the down migration to drop).
 */
import { RepositoryError } from '@dankdash/types';
import { sql } from 'drizzle-orm';
import { type Logger } from 'pino';
import { type Database } from './client.js';
import { blindIndex, columnProtection } from './column-protection.js';
import { DOCUMENT_HASH_CONTEXT } from './document-hash.js';
import { ENCRYPTION_CONTEXT } from './encryption.js';

export interface RestrictedColumnTarget {
  readonly table: string;
  readonly plaintextColumn: string;
  readonly sealedColumn: string;
  readonly context: string;
  /** Postgres `date` plaintext — read as text, restored with a `::date` cast. */
  readonly isDate: boolean;
  /** Optional blind-index column maintained alongside the sealed value. */
  readonly blindIndex?: { readonly column: string; readonly context: string };
}

export const RESTRICTED_COLUMN_TARGETS: readonly RestrictedColumnTarget[] = [
  {
    table: 'users',
    plaintextColumn: 'date_of_birth',
    sealedColumn: 'date_of_birth_enc',
    context: ENCRYPTION_CONTEXT.USER_DATE_OF_BIRTH,
    isDate: true,
  },
  {
    table: 'payment_methods',
    plaintextColumn: 'aeropay_payment_method_ref',
    sealedColumn: 'aeropay_payment_method_ref_enc',
    context: ENCRYPTION_CONTEXT.PAYMENT_METHOD_AEROPAY_REF,
    isDate: false,
    blindIndex: {
      column: 'aeropay_payment_method_ref_hash',
      context: DOCUMENT_HASH_CONTEXT.PAYMENT_METHOD_AEROPAY_REF,
    },
  },
  {
    table: 'payment_methods',
    plaintextColumn: 'bank_name',
    sealedColumn: 'bank_name_enc',
    context: ENCRYPTION_CONTEXT.PAYMENT_METHOD_BANK_NAME,
    isDate: false,
  },
  {
    table: 'dispensaries',
    plaintextColumn: 'aeropay_account_ref',
    sealedColumn: 'aeropay_account_ref_enc',
    context: ENCRYPTION_CONTEXT.DISPENSARY_AEROPAY_ACCOUNT_REF,
    isDate: false,
  },
  {
    table: 'drivers',
    plaintextColumn: 'aeropay_account_ref',
    sealedColumn: 'aeropay_account_ref_enc',
    context: ENCRYPTION_CONTEXT.DRIVER_AEROPAY_ACCOUNT_REF,
    isDate: false,
  },
  {
    table: 'age_verifications',
    plaintextColumn: 'document_dob_value',
    sealedColumn: 'document_dob_value_enc',
    context: ENCRYPTION_CONTEXT.AGE_VERIFICATION_DOCUMENT_DOB,
    isDate: true,
  },
];

export interface BackfillOptions {
  readonly db: Database;
  readonly logger?: Logger;
  /** Rows per transaction. Default 500. */
  readonly batchSize?: number;
  /** Inverse mode (pre-rollback): decrypt sealed values into NULL plaintext. */
  readonly restorePlaintext?: boolean;
  /** Restrict to a subset (tests). Defaults to every target. */
  readonly targets?: readonly RestrictedColumnTarget[];
}

export interface BackfillColumnReport {
  readonly table: string;
  readonly column: string;
  readonly processed: number;
  /** Rows still needing work when the run stopped (0 = complete). */
  readonly remaining: number;
}

const DEFAULT_BATCH = 500;

interface PendingRow extends Record<string, unknown> {
  readonly id: string;
  readonly value: string | null;
  readonly sealed: Uint8Array | null;
}

function ident(name: string): ReturnType<typeof sql.raw> {
  // Identifiers come only from the constant target list above, never from
  // input; the assert keeps it that way if someone widens `targets`.
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new RepositoryError('unsafe identifier in restricted backfill target', { name });
  }
  return sql.raw(`"${name}"`);
}

function toBytes(value: unknown): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  throw new RepositoryError('expected bytea column to decode as Uint8Array');
}

async function sealBatch(
  db: Database,
  target: RestrictedColumnTarget,
  batchSize: number,
): Promise<number> {
  const { encryption } = columnProtection();
  return db.transaction(async (tx) => {
    const plain = ident(target.plaintextColumn);
    const rows = await tx.execute<PendingRow>(sql`
      SELECT id::text AS id, ${plain}::text AS value, NULL::bytea AS sealed
      FROM ${ident(target.table)}
      WHERE ${plain} IS NOT NULL
      ORDER BY id
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `);
    let sealed = 0;
    for (const row of rows) {
      if (row.value === null) continue;
      const ciphertext = Buffer.from(encryption.encryptString(row.value, target.context));
      const hashSet =
        target.blindIndex === undefined
          ? sql``
          : sql`, ${ident(target.blindIndex.column)} = ${Buffer.from(
              blindIndex(row.value, target.blindIndex.context),
            )}`;
      const updated = await tx.execute(sql`
        UPDATE ${ident(target.table)}
        SET ${ident(target.sealedColumn)} = ${ciphertext}, ${plain} = NULL${hashSet}
        WHERE id = ${row.id}::uuid AND ${plain}::text = ${row.value}
      `);
      sealed += updated.count;
    }
    return sealed;
  });
}

async function restoreBatch(
  db: Database,
  target: RestrictedColumnTarget,
  batchSize: number,
): Promise<number> {
  const { encryption } = columnProtection();
  return db.transaction(async (tx) => {
    const plain = ident(target.plaintextColumn);
    const enc = ident(target.sealedColumn);
    const rows = await tx.execute<PendingRow>(sql`
      SELECT id::text AS id, NULL::text AS value, ${enc} AS sealed
      FROM ${ident(target.table)}
      WHERE ${enc} IS NOT NULL AND ${plain} IS NULL
      ORDER BY id
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `);
    let restored = 0;
    for (const row of rows) {
      const sealedBytes = toBytes(row.sealed);
      if (sealedBytes === null) continue;
      const plaintext = encryption.decryptString(sealedBytes, target.context);
      const cast = target.isDate ? sql`${plaintext}::date` : sql`${plaintext}`;
      const updated = await tx.execute(sql`
        UPDATE ${ident(target.table)} SET ${plain} = ${cast}
        WHERE id = ${row.id}::uuid AND ${plain} IS NULL
      `);
      restored += updated.count;
    }
    return restored;
  });
}

async function countRemaining(
  db: Database,
  target: RestrictedColumnTarget,
  restore: boolean,
): Promise<number> {
  const plain = ident(target.plaintextColumn);
  const where = restore
    ? sql`${ident(target.sealedColumn)} IS NOT NULL AND ${plain} IS NULL`
    : sql`${plain} IS NOT NULL`;
  const [row] = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM ${ident(target.table)} WHERE ${where}`,
  );
  return row?.n ?? 0;
}

/**
 * Clear sealed DOBs left on soft-deleted users (an old-instance deletion
 * during the rolling deploy NULLs only the plaintext column). Returns the
 * number of rows scrubbed.
 */
async function scrubDeletedUserDobs(db: Database): Promise<number> {
  const result = await db.execute(sql`
    UPDATE users SET date_of_birth_enc = NULL
    WHERE deleted_at IS NOT NULL AND date_of_birth_enc IS NOT NULL AND date_of_birth IS NULL
  `);
  return result.count;
}

/**
 * Run the backfill to completion (or until a batch makes no progress, e.g.
 * every remaining row is locked by another writer — re-run later). Requires
 * column protection to be installed.
 */
export async function backfillRestrictedColumns(
  opts: BackfillOptions,
): Promise<readonly BackfillColumnReport[]> {
  const batchSize = opts.batchSize ?? DEFAULT_BATCH;
  const restore = opts.restorePlaintext ?? false;
  const reports: BackfillColumnReport[] = [];
  // Fail closed before touching anything if the cipher is missing.
  columnProtection();

  for (const target of opts.targets ?? RESTRICTED_COLUMN_TARGETS) {
    let processed = 0;
    for (;;) {
      const n = restore
        ? await restoreBatch(opts.db, target, batchSize)
        : await sealBatch(opts.db, target, batchSize);
      processed += n;
      if (n === 0) break;
      opts.logger?.info(
        { table: target.table, column: target.plaintextColumn, batch: n, processed },
        restore ? 'restricted backfill: restored batch' : 'restricted backfill: sealed batch',
      );
    }
    if (!restore && target.table === 'users' && target.sealedColumn === 'date_of_birth_enc') {
      const scrubbed = await scrubDeletedUserDobs(opts.db);
      if (scrubbed > 0) {
        opts.logger?.info(
          { table: target.table, column: target.sealedColumn, scrubbed },
          'restricted backfill: cleared sealed DOB on soft-deleted users',
        );
      }
    }
    const remaining = await countRemaining(opts.db, target, restore);
    reports.push({ table: target.table, column: target.plaintextColumn, processed, remaining });
  }
  return reports;
}
