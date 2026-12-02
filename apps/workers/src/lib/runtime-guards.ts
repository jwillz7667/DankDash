/**
 * Boot-time guards and shared runtime settings for the workers process.
 */
import { ConfigError } from '@dankdash/types';
import { type RedisOptions } from 'ioredis';

/**
 * Audit H-5: with Metrc disabled, no sale is reported to the state and
 * nothing notices. The authoritative production refusal lives in the
 * shared env checks; the workers process also refuses to start, so a
 * misconfigured deploy crash-loops loudly instead of running every other
 * cron while silently skipping state reporting.
 */
export function assertMetrcEnabledInProduction(env: {
  readonly NODE_ENV: string;
  readonly ENABLE_METRC: boolean;
}): void {
  if (env.NODE_ENV === 'production' && !env.ENABLE_METRC) {
    throw new ConfigError(
      'CONFIG_INVALID',
      'ENABLE_METRC must be true in production: every delivered order must be reported to Metrc',
      { NODE_ENV: env.NODE_ENV, ENABLE_METRC: env.ENABLE_METRC },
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
