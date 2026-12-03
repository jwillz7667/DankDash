import { describe, expect, it } from 'vitest';
import { buildAllowRequest, buildCorsConfig, type AllowRequest } from './server.js';

function decide(hook: AllowRequest, origin: string | undefined): boolean {
  let result: boolean | undefined;
  hook({ headers: origin === undefined ? {} : { origin } }, (_err, success) => {
    result = success;
  });
  if (result === undefined) throw new TypeError('allowRequest did not answer synchronously');
  return result;
}

describe('buildCorsConfig', () => {
  it('fails closed in production when no origins are configured', () => {
    expect(buildCorsConfig({ NODE_ENV: 'production', SOCKET_CORS_ORIGINS: '' })).toEqual({
      origin: false,
    });
    expect(buildCorsConfig({ NODE_ENV: 'production', SOCKET_CORS_ORIGINS: '  ' })).toEqual({
      origin: false,
    });
  });

  it('reflects any origin only outside production', () => {
    expect(buildCorsConfig({ NODE_ENV: 'development', SOCKET_CORS_ORIGINS: '' })).toEqual({
      origin: true,
    });
  });

  it('uses the explicit allow-list when set', () => {
    expect(
      buildCorsConfig({
        NODE_ENV: 'production',
        SOCKET_CORS_ORIGINS: 'https://portal.dankdash.com, https://admin.dankdash.com',
      }),
    ).toEqual({ origin: ['https://portal.dankdash.com', 'https://admin.dankdash.com'] });
  });
});

describe('buildAllowRequest (every transport, L-20)', () => {
  it('refuses any browser origin in production when no origins are configured', () => {
    const hook = buildAllowRequest({ NODE_ENV: 'production', SOCKET_CORS_ORIGINS: '' });
    expect(decide(hook, 'https://evil.example')).toBe(false);
    expect(decide(hook, 'null')).toBe(false);
    // Native clients send no Origin header.
    expect(decide(hook, undefined)).toBe(true);
  });

  it('allows only listed origins when an allow-list is set', () => {
    const hook = buildAllowRequest({
      NODE_ENV: 'production',
      SOCKET_CORS_ORIGINS: 'https://portal.dankdash.com',
    });
    expect(decide(hook, 'https://portal.dankdash.com')).toBe(true);
    expect(decide(hook, 'https://portal.dankdash.com.evil.example')).toBe(false);
    expect(decide(hook, undefined)).toBe(true);
  });

  it('allows any origin outside production with no allow-list', () => {
    const hook = buildAllowRequest({ NODE_ENV: 'development', SOCKET_CORS_ORIGINS: '' });
    expect(decide(hook, 'http://localhost:3000')).toBe(true);
  });
});
