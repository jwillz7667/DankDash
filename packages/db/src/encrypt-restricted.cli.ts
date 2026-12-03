#!/usr/bin/env node
/**
 * `pnpm --filter @dankdash/db encrypt-restricted [--restore-plaintext] [--batch-size=N]`
 *
 * Seals legacy plaintext Restricted columns (migration 0034, audit M-17).
 * Idempotent and safe to re-run; exits 0 only when every target reports zero
 * remaining rows, 3 when rows remain (e.g. locked by concurrent writers —
 * re-run), 2 on configuration errors, 1 on failure.
 *
 * Required env: DATABASE_URL, COLUMN_ENCRYPTION_KEY_BASE64,
 * DOCUMENT_HASH_PEPPER_BASE64 (the blind index for payment-method refs).
 * See docs/runbooks/restricted-column-encryption.md.
 */
import { pino } from 'pino';
import { createPool } from './client.js';
import { installColumnProtection } from './column-protection.js';
import { createDocumentHasherFromBase64 } from './document-hash.js';
import { backfillRestrictedColumns } from './encrypt-restricted.js';
import { createEncryptionServiceFromBase64 } from './encryption.js';

const DEFAULT_BATCH = 500;

function parseBatchSize(args: readonly string[]): number | null {
  const flag = args.find((arg) => arg.startsWith('--batch-size='));
  if (flag === undefined) return DEFAULT_BATCH;
  const value = Number(flag.slice('--batch-size='.length));
  return Number.isInteger(value) && value > 0 && value <= 10_000 ? value : null;
}

async function main(): Promise<number> {
  const logger = pino({ level: process.env['LOG_LEVEL'] ?? 'info' });
  const args = process.argv.slice(2);
  const restorePlaintext = args.includes('--restore-plaintext');
  const batchSize = parseBatchSize(args);
  const databaseUrl = process.env['DATABASE_URL'];
  const key = process.env['COLUMN_ENCRYPTION_KEY_BASE64'];
  const pepper = process.env['DOCUMENT_HASH_PEPPER_BASE64'];

  if (batchSize === null) {
    logger.error('encrypt-restricted: --batch-size must be an integer between 1 and 10000');
    return 2;
  }
  if (databaseUrl === undefined || databaseUrl === '') {
    logger.error('encrypt-restricted: DATABASE_URL is required');
    return 2;
  }
  if (key === undefined || key === '' || pepper === undefined || pepper === '') {
    logger.error(
      'encrypt-restricted: COLUMN_ENCRYPTION_KEY_BASE64 and DOCUMENT_HASH_PEPPER_BASE64 are required',
    );
    return 2;
  }

  installColumnProtection({
    encryption: createEncryptionServiceFromBase64(key),
    hasher: createDocumentHasherFromBase64(pepper),
  });

  const pool = createPool({ databaseUrl, logger, statementTimeoutMs: 0 });
  try {
    const reports = await backfillRestrictedColumns({
      db: pool.db,
      logger,
      batchSize,
      restorePlaintext,
    });
    for (const report of reports) {
      logger.info(report, 'encrypt-restricted: column summary');
    }
    const remaining = reports.reduce((sum, r) => sum + r.remaining, 0);
    if (remaining > 0) {
      logger.warn({ remaining }, 'encrypt-restricted: rows remain; re-run to finish');
      return 3;
    }
    logger.info({ restorePlaintext }, 'encrypt-restricted: complete');
    return 0;
  } catch (error) {
    logger.error({ err: error }, 'encrypt-restricted: failed');
    return 1;
  } finally {
    await pool.close();
  }
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((error: unknown) => {
    process.stderr.write(`encrypt-restricted: unhandled ${String(error)}\n`);
    process.exit(1);
  });
