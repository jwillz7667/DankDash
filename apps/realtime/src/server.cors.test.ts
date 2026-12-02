import { describe, expect, it } from 'vitest';
import { buildCorsConfig } from './server.js';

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
