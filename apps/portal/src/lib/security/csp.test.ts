// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildContentSecurityPolicy, generateNonce } from './csp.js';

describe('buildContentSecurityPolicy (L-8)', () => {
  const policy = buildContentSecurityPolicy('abc123==', {
    realtimeUrl: 'https://rt.dankdash.test',
    imageBaseUrl: 'https://cdn.dankdash.test/products',
    isDevelopment: false,
  });

  it('locks scripts to the nonce with strict-dynamic and no unsafe-inline/eval', () => {
    const scriptSrc = policy.split('; ').find((d) => d.startsWith('script-src ')) ?? '';
    expect(scriptSrc).toBe("script-src 'self' 'nonce-abc123==' 'strict-dynamic'");
    expect(scriptSrc).not.toContain('unsafe');
  });

  it('forbids framing, plugins and foreign base/form targets', () => {
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'self'");
    expect(policy).toContain("form-action 'self'");
    expect(policy).toContain('upgrade-insecure-requests');
  });

  it('allows exactly the realtime, upload, tile and image peers', () => {
    const connect = policy.split('; ').find((d) => d.startsWith('connect-src ')) ?? '';
    expect(connect).toBe(
      "connect-src 'self' https://rt.dankdash.test wss://rt.dankdash.test https://*.r2.cloudflarestorage.com https://tiles.openfreemap.org",
    );
    const img = policy.split('; ').find((d) => d.startsWith('img-src ')) ?? '';
    expect(img).toContain('https://cdn.dankdash.test');
  });

  it('relaxes only eval and HMR websockets in development', () => {
    const dev = buildContentSecurityPolicy('n', {
      realtimeUrl: 'http://localhost:3010',
      isDevelopment: true,
    });
    expect(dev).toContain("'unsafe-eval'");
    expect(dev).toContain('ws://localhost:3010');
    expect(dev).not.toContain('upgrade-insecure-requests');
  });
});

describe('generateNonce', () => {
  it('returns a fresh base64 value of 128 bits each call', () => {
    const a = generateNonce();
    const b = generateNonce();
    expect(a).not.toBe(b);
    expect(atob(a)).toHaveLength(16);
  });
});

describe('next.config security headers (L-8)', () => {
  it('sends HSTS, nosniff, frame denial, referrer and permissions policies everywhere', async () => {
    const configPath = '../../../next.config.mjs';
    const mod = (await import(/* @vite-ignore */ configPath)) as unknown as {
      default: {
        headers: () => Promise<
          Array<{ source: string; headers: Array<{ key: string; value: string }> }>
        >;
      };
    };
    const rules = await mod.default.headers();
    expect(rules[0]?.source).toBe('/:path*');
    const headers = new Map((rules[0]?.headers ?? []).map((h) => [h.key, h.value]));
    expect(headers.get('Strict-Transport-Security')).toContain('max-age=63072000');
    expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(headers.get('X-Frame-Options')).toBe('DENY');
    expect(headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(headers.get('Permissions-Policy')).toContain('camera=()');
    expect(headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  });
});
