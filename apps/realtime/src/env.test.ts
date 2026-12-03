import { describe, expect, it } from 'vitest';
import { loadRealtimeEnv, RealtimeEnvValidationError } from './env.js';

describe('loadRealtimeEnv', () => {
  it('honours ALLOW_PARTIAL_ENV outside production', () => {
    const env = loadRealtimeEnv({ source: { NODE_ENV: 'test', ALLOW_PARTIAL_ENV: '1' } });
    expect(env.NODE_ENV).toBe('test');
  });

  it('refuses partial mode in production even when explicitly requested', () => {
    expect(() =>
      loadRealtimeEnv({ source: { NODE_ENV: 'production', ALLOW_PARTIAL_ENV: '1' } }),
    ).toThrow(RealtimeEnvValidationError);
    expect(() =>
      loadRealtimeEnv({ source: { NODE_ENV: 'production' }, allowPartial: true }),
    ).toThrow(/JWT_PUBLIC_KEY_BASE64/u);
  });
});
