import { ConfigError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  SHUTDOWN_HARD_DEADLINE_MS,
  SHUTDOWN_TICK_DRAIN_MS,
  assertMetrcEnabledInProduction,
  requestRedisOptions,
} from './runtime-guards.js';

describe('assertMetrcEnabledInProduction (audit H-5)', () => {
  const PROD_METRC = 'https://api-mn.metrc.com';
  const SANDBOX_METRC = 'https://sandbox-api-mn.metrc.com';

  it('refuses to boot production with Metrc disabled', () => {
    expect(() =>
      assertMetrcEnabledInProduction({
        NODE_ENV: 'production',
        ENABLE_METRC: false,
        METRC_API_BASE_URL: PROD_METRC,
      }),
    ).toThrow(ConfigError);
    expect(() =>
      assertMetrcEnabledInProduction({
        NODE_ENV: 'production',
        DEPLOYMENT_ENVIRONMENT: 'production',
        ENABLE_METRC: false,
        METRC_API_BASE_URL: PROD_METRC,
      }),
    ).toThrow(ConfigError);
  });

  it('allows production with Metrc on, and a local process with Metrc off', () => {
    expect(() =>
      assertMetrcEnabledInProduction({
        NODE_ENV: 'production',
        ENABLE_METRC: true,
        METRC_API_BASE_URL: PROD_METRC,
      }),
    ).not.toThrow();
    expect(() =>
      assertMetrcEnabledInProduction({
        NODE_ENV: 'development',
        ENABLE_METRC: false,
        METRC_API_BASE_URL: PROD_METRC,
      }),
    ).not.toThrow();
  });

  it('keys on DEPLOYMENT_ENVIRONMENT, so staging with NODE_ENV=production may run Metrc off', () => {
    expect(() =>
      assertMetrcEnabledInProduction({
        NODE_ENV: 'production',
        DEPLOYMENT_ENVIRONMENT: 'staging',
        ENABLE_METRC: false,
        METRC_API_BASE_URL: PROD_METRC,
      }),
    ).not.toThrow();
  });

  it('refuses a non-production deployment that would report to production Metrc', () => {
    for (const deployment of ['staging', 'preview', 'local'] as const) {
      expect(() =>
        assertMetrcEnabledInProduction({
          NODE_ENV: 'production',
          DEPLOYMENT_ENVIRONMENT: deployment,
          ENABLE_METRC: true,
          METRC_API_BASE_URL: PROD_METRC,
        }),
      ).toThrow(ConfigError);
    }
  });

  it('allows a non-production deployment against the Metrc sandbox or a local stub', () => {
    expect(() =>
      assertMetrcEnabledInProduction({
        NODE_ENV: 'production',
        DEPLOYMENT_ENVIRONMENT: 'staging',
        ENABLE_METRC: true,
        METRC_API_BASE_URL: SANDBOX_METRC,
      }),
    ).not.toThrow();
    expect(() =>
      assertMetrcEnabledInProduction({
        NODE_ENV: 'development',
        ENABLE_METRC: true,
        METRC_API_BASE_URL: 'http://127.0.0.1:4010',
      }),
    ).not.toThrow();
  });
});

describe('requestRedisOptions (audit M-26)', () => {
  it('fails commands fast instead of queueing them during an outage', () => {
    expect(requestRedisOptions()).toMatchObject({
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      commandTimeout: 2_000,
      family: 0,
    });
  });
});

describe('shutdown budget (audit M-5)', () => {
  it('drains ticks and exits before Railway kills the process at 30 s', () => {
    expect(SHUTDOWN_TICK_DRAIN_MS).toBeLessThan(SHUTDOWN_HARD_DEADLINE_MS);
    expect(SHUTDOWN_HARD_DEADLINE_MS).toBeLessThan(30_000);
  });
});
