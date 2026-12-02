import { ConfigError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  SHUTDOWN_HARD_DEADLINE_MS,
  SHUTDOWN_TICK_DRAIN_MS,
  assertMetrcEnabledInProduction,
  requestRedisOptions,
} from './runtime-guards.js';

describe('assertMetrcEnabledInProduction (audit H-5)', () => {
  it('refuses to boot production with Metrc disabled', () => {
    expect(() =>
      assertMetrcEnabledInProduction({ NODE_ENV: 'production', ENABLE_METRC: false }),
    ).toThrow(ConfigError);
  });

  it('allows production with Metrc on, and any non-production setting', () => {
    expect(() =>
      assertMetrcEnabledInProduction({ NODE_ENV: 'production', ENABLE_METRC: true }),
    ).not.toThrow();
    expect(() =>
      assertMetrcEnabledInProduction({ NODE_ENV: 'development', ENABLE_METRC: false }),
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
