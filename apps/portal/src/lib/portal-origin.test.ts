import { ConfigError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { configuredAuthUrl, resolvePortalOrigin } from './portal-origin.js';

function h(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

describe('resolvePortalOrigin', () => {
  it('prefers the configured AUTH_URL over request headers', () => {
    expect(
      resolvePortalOrigin({
        authUrl: 'https://portal.dankdash.com/api/auth',
        headers: h({ host: 'evil.example' }),
      }),
    ).toBe('https://portal.dankdash.com');
  });

  it('derives the origin from forwarded headers when AUTH_URL is unset', () => {
    expect(
      resolvePortalOrigin({
        headers: h({
          'x-forwarded-host': 'portal.dankdash.com, internal',
          'x-forwarded-proto': 'https',
        }),
      }),
    ).toBe('https://portal.dankdash.com');
  });

  it('falls back to host and the supplied protocol', () => {
    expect(
      resolvePortalOrigin({
        headers: h({ host: 'localhost:3000' }),
        fallback: { host: 'ignored', protocol: 'http:' },
      }),
    ).toBe('http://localhost:3000');
    expect(resolvePortalOrigin({ headers: h({ host: '[::1]:3000' }) })).toBe('https://[::1]:3000');
  });

  it.each([
    ['userinfo smuggling', { host: 'localhost@evil.com' }],
    ['a path in the host', { host: 'portal.dankdash.com/@evil.com' }],
    ['a javascript protocol', { host: 'portal.dankdash.com', 'x-forwarded-proto': 'javascript' }],
  ])('refuses %s', (_label, headers) => {
    expect(() => resolvePortalOrigin({ headers: h(headers) })).toThrow(ConfigError);
  });

  it('refuses when no host is known at all', () => {
    expect(() => resolvePortalOrigin({ headers: h({}) })).toThrow(ConfigError);
  });

  it('ignores a non-http AUTH_URL and falls back to headers', () => {
    expect(
      resolvePortalOrigin({ authUrl: 'javascript:alert(1)', headers: h({ host: 'p.test' }) }),
    ).toBe('https://p.test');
  });
});

describe('configuredAuthUrl', () => {
  it('reads AUTH_URL, then NEXTAUTH_URL', () => {
    expect(configuredAuthUrl({ AUTH_URL: 'https://a.test', NEXTAUTH_URL: 'https://b.test' })).toBe(
      'https://a.test',
    );
    expect(configuredAuthUrl({ NEXTAUTH_URL: 'https://b.test' })).toBe('https://b.test');
    expect(configuredAuthUrl({})).toBeUndefined();
  });
});
