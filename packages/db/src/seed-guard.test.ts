import { ConfigError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { assertSeedAllowed, assertSeedNodeEnv } from './seed-guard.js';

describe('assertSeedAllowed', () => {
  it('allows development and test with the explicit opt-in', () => {
    expect(() =>
      assertSeedAllowed({ NODE_ENV: 'development', DANKDASH_ALLOW_SEED: '1' }),
    ).not.toThrow();
    expect(() => assertSeedAllowed({ NODE_ENV: 'test', DANKDASH_ALLOW_SEED: '1' })).not.toThrow();
  });

  it.each([['production'], ['staging'], [undefined], ['dev'], ['']])(
    'refuses NODE_ENV=%s even with the opt-in',
    (nodeEnv) => {
      expect(() => assertSeedAllowed({ NODE_ENV: nodeEnv, DANKDASH_ALLOW_SEED: '1' })).toThrow(
        ConfigError,
      );
    },
  );

  it.each([[undefined], ['0'], ['true'], ['yes']])(
    'refuses without DANKDASH_ALLOW_SEED=1 (got %s)',
    (flag) => {
      expect(() =>
        assertSeedAllowed({ NODE_ENV: 'development', DANKDASH_ALLOW_SEED: flag }),
      ).toThrow(/DANKDASH_ALLOW_SEED=1/);
    },
  );
});

describe('assertSeedNodeEnv', () => {
  it('does not require the opt-in flag (programmatic test callers)', () => {
    expect(() => assertSeedNodeEnv({ NODE_ENV: 'test' })).not.toThrow();
    expect(() => assertSeedNodeEnv({ NODE_ENV: 'staging' })).toThrow(/NODE_ENV=staging/);
  });
});
