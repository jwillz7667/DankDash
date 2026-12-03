/**
 * One-shot ops CLI that applies the R2 bucket CORS policy required for
 * browser direct-to-R2 uploads (presigned PUT). Without a matching CORS rule
 * the browser preflight is rejected before the PUT is sent, so every vendor
 * image upload fails regardless of a valid signature.
 *
 * Runs against the same R2 credentials the API uses. In production, invoke it
 * inside the api container (which has R2_* in its env), mirroring the DB
 * migrate CLI:
 *
 *   railway ssh --service @dankdash/api -- \
 *     node packages/storage/dist/cors.cli.js < /dev/null
 *
 * Allowed origins default to the portal's production + www domains and the
 * local dev origin, and can be overridden with a comma-separated
 * R2_CORS_ALLOWED_ORIGINS env var. Idempotent — it replaces the bucket CORS
 * configuration wholesale on each run.
 */
import { pino } from 'pino';
import { applyR2Cors } from './cors.js';
import { R2Storage } from './r2.js';

async function main(): Promise<void> {
  const logger = pino({ name: 'storage.cors' });
  const { config, allowedOrigins } = await applyR2Cors(
    process.env,
    (r2Config) => new R2Storage(r2Config),
  );
  logger.info({ bucket: config.bucket, allowedOrigins }, 'applied R2 bucket CORS configuration');
}

main().catch((error: unknown) => {
  const logger = pino({ name: 'storage.cors' });
  logger.error(
    { err: error instanceof Error ? { name: error.name, message: error.message } : error },
    'failed to apply R2 bucket CORS configuration',
  );
  process.exitCode = 1;
});
