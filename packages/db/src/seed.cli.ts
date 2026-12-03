#!/usr/bin/env node
import { pino } from 'pino';
import { createPool } from './client.js';
import { installColumnProtection } from './column-protection.js';
import { createDocumentHasherFromBase64 } from './document-hash.js';
import { createEncryptionServiceFromBase64 } from './encryption.js';
import { assertSeedAllowed } from './seed-guard.js';
import { seed } from './seed.js';

interface CliEnv {
  readonly DATABASE_URL?: string;
  readonly COLUMN_ENCRYPTION_KEY_BASE64?: string;
  readonly DOCUMENT_HASH_PEPPER_BASE64?: string;
  readonly DANKDASH_ALLOW_SEED?: string;
  readonly DANKDASH_SEED_TRUNCATE?: string;
  readonly LOG_LEVEL?: string;
  readonly NODE_ENV?: string;
}

async function main(): Promise<number> {
  const env = process.env as unknown as CliEnv;
  if (env.DATABASE_URL === undefined || env.DATABASE_URL === '') {
    process.stderr.write('seed: DATABASE_URL is required\n');
    return 2;
  }

  const isProduction = env.NODE_ENV === 'production';
  const loggerOpts = isProduction
    ? { level: env.LOG_LEVEL ?? 'info' }
    : {
        level: env.LOG_LEVEL ?? 'info',
        transport: { target: 'pino-pretty', options: { colorize: true, singleLine: true } },
      };
  const logger = pino(loggerOpts);

  // Allowlist, not denylist: NODE_ENV must be development/test AND the
  // caller must opt in with DANKDASH_ALLOW_SEED=1 (audit L-2).
  try {
    assertSeedAllowed(env);
  } catch (error) {
    logger.error({ err: error }, 'seed: refusing to run');
    return 2;
  }

  // The seed writes Restricted columns sealed, exactly like the repositories
  // (migration 0034), so it needs the same key material as the API.
  if (
    env.COLUMN_ENCRYPTION_KEY_BASE64 === undefined ||
    env.COLUMN_ENCRYPTION_KEY_BASE64 === '' ||
    env.DOCUMENT_HASH_PEPPER_BASE64 === undefined ||
    env.DOCUMENT_HASH_PEPPER_BASE64 === ''
  ) {
    logger.error('seed: COLUMN_ENCRYPTION_KEY_BASE64 and DOCUMENT_HASH_PEPPER_BASE64 are required');
    return 2;
  }
  installColumnProtection({
    encryption: createEncryptionServiceFromBase64(env.COLUMN_ENCRYPTION_KEY_BASE64),
    hasher: createDocumentHasherFromBase64(env.DOCUMENT_HASH_PEPPER_BASE64),
  });

  // Default true; opt out with DANKDASH_SEED_TRUNCATE=false for incremental dev use.
  const truncate = env.DANKDASH_SEED_TRUNCATE !== 'false';

  const pool = createPool({ databaseUrl: env.DATABASE_URL, logger, rlsContext: 'system' });
  try {
    logger.warn({ truncate }, 'seed: starting (DESTRUCTIVE — wipes domain tables)');
    const summary = await seed({ db: pool.db, logger, truncate });
    logger.info(summary, 'seed: done');
    return 0;
  } catch (error) {
    logger.error({ err: error }, 'seed: failed');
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
    process.stderr.write(`seed: unhandled ${String(error)}\n`);
    process.exit(1);
  });
