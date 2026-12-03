import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiBaseUrl, cookieSecure } from './env.js';
import { CheckoutError } from './errors.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('apiBaseUrl', () => {
  it('prefers CHECKOUT_API_BASE_URL and strips trailing slashes', () => {
    vi.stubEnv('CHECKOUT_API_BASE_URL', 'https://api.internal//');
    vi.stubEnv('INTERNAL_API_BASE_URL', 'https://other.internal');
    expect(apiBaseUrl()).toBe('https://api.internal');
  });

  it('falls back to INTERNAL_API_BASE_URL', () => {
    vi.stubEnv('CHECKOUT_API_BASE_URL', undefined);
    vi.stubEnv('INTERNAL_API_BASE_URL', 'https://other.internal');
    expect(apiBaseUrl()).toBe('https://other.internal');
  });

  it('defaults to the local dev API outside production', () => {
    vi.stubEnv('CHECKOUT_API_BASE_URL', '');
    vi.stubEnv('INTERNAL_API_BASE_URL', undefined);
    vi.stubEnv('NODE_ENV', 'test');
    expect(apiBaseUrl()).toBe('http://localhost:3000');
  });

  it('fails closed in production when unset', () => {
    vi.stubEnv('CHECKOUT_API_BASE_URL', undefined);
    vi.stubEnv('INTERNAL_API_BASE_URL', undefined);
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => apiBaseUrl()).toThrow(CheckoutError);
  });
});

describe('cookieSecure', () => {
  it('is true only in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(cookieSecure()).toBe(true);
    vi.stubEnv('NODE_ENV', 'development');
    expect(cookieSecure()).toBe(false);
  });
});
