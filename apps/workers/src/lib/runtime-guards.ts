/**
 * Boot-time guards and shared runtime settings for the workers process.
 */
import { type Env, resolveDeploymentEnvironment } from '@dankdash/config';
import { ConfigError } from '@dankdash/types';
import { type RedisOptions } from 'ioredis';

/**
 * Audit H-5: with Metrc disabled, no sale is reported to the state and
 * nothing notices. The authoritative production refusal lives in the
 * shared env checks; the workers process also refuses to start, so a
 * misconfigured deploy crash-loops loudly instead of running every other
 * cron while silently skipping state reporting.
 *
 * Keyed on the deployment environment, not NODE_ENV: the shared Railway
 * service file pins NODE_ENV=production for staging and preview too.
 * Production (explicit, or inferred from NODE_ENV when
 * DEPLOYMENT_ENVIRONMENT is unset) must report. Any other deployment that
 * enables Metrc must point at a sandbox host, never production Metrc, so a
 * staging "delivery" is never filed with the state.
 */
const METRC_HOST_SUFFIX = '.metrc.com';

function isProductionMetrcHost(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    // An unparseable URL cannot be proven safe; the schema already
    // validates it as a URL, so this only guards direct callers.
    return true;
  }
  return host.endsWith(METRC_HOST_SUFFIX) && !host.includes('sandbox');
}

export function assertMetrcEnabledInProduction(env: {
  readonly NODE_ENV: Env['NODE_ENV'];
  readonly DEPLOYMENT_ENVIRONMENT?: Env['DEPLOYMENT_ENVIRONMENT'];
  readonly ENABLE_METRC: boolean;
  readonly METRC_API_BASE_URL: string;
}): void {
  const deployment = resolveDeploymentEnvironment(env);
  const context = {
    NODE_ENV: env.NODE_ENV,
    DEPLOYMENT_ENVIRONMENT: deployment,
    ENABLE_METRC: env.ENABLE_METRC,
  };
  if (deployment === 'production') {
    if (!env.ENABLE_METRC) {
      throw new ConfigError(
        'CONFIG_INVALID',
        'ENABLE_METRC must be true in production: every delivered order must be reported to Metrc',
        context,
      );
    }
    return;
  }
  if (env.ENABLE_METRC && isProductionMetrcHost(env.METRC_API_BASE_URL)) {
    throw new ConfigError(
      'CONFIG_INVALID',
      `Non-production deployment (${deployment}) has ENABLE_METRC=true against production Metrc; point METRC_API_BASE_URL at the Metrc sandbox`,
      { ...context, METRC_API_BASE_URL: env.METRC_API_BASE_URL },
    );
  }
}

/**
 * ioredis options for request/response connections (realtime publish,
 * ETA cache, notification dedupe). Audit M-26: with the defaults
 * (`maxRetriesPerRequest: null`, offline queue on) a command issued during
 * a Redis outage waits forever, so cron ticks hang and pile up. These fail
 * a command fast instead; every caller treats these paths as best-effort.
 *
 * The blocking XREADGROUP connection of location ingest is the one client
 * that keeps `maxRetriesPerRequest: null`, because its BLOCK call is
 * expected to wait.
 */
export const REQUEST_REDIS_COMMAND_TIMEOUT_MS = 2_000;

export function requestRedisOptions(): RedisOptions {
  return {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    commandTimeout: REQUEST_REDIS_COMMAND_TIMEOUT_MS,
    enableReadyCheck: true,
    // Required for Railway private networking (see
    // apps/api/src/infrastructure/redis.module.ts).
    family: 0,
  };
}

/**
 * Railway sends SIGKILL 30 s after SIGTERM. In-flight ticks get this long
 * to finish; the remaining budget covers closing connections and flushing
 * telemetry (audit M-5).
 */
export const SHUTDOWN_TICK_DRAIN_MS = 20_000;
/** Absolute ceiling: exit before Railway's SIGKILL even if a close hangs. */
export const SHUTDOWN_HARD_DEADLINE_MS = 28_000;
