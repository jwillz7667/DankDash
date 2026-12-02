import { describe, expect, it, vi } from 'vitest';
import { buildContentSecurityPolicy, generateNonce } from './csp.js';
import { createLogger, redactHandoff, sanitizeForLog } from './log.js';

describe('handoff redaction (L-9)', () => {
  it('masks the handoff query value in URLs', () => {
    expect(redactHandoff('https://app.dankdash.test/checkout?handoff=eyJabc.def.ghi&x=1')).toBe(
      'https://app.dankdash.test/checkout?handoff=[REDACTED]&x=1',
    );
  });

  it('redacts handoff/token keys and URL strings in context', () => {
    expect(
      sanitizeForLog({
        handoff: 'eyJ',
        accessToken: 't',
        url: '/checkout?handoff=eyJ',
        code: 'EXCHANGE_FAILED',
      }),
    ).toEqual({
      handoff: '[REDACTED]',
      accessToken: '[REDACTED]',
      url: '/checkout?handoff=[REDACTED]',
      code: 'EXCHANGE_FAILED',
    });
  });

  it('never prints the token through the logger', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createLogger('t').warn('failed for /checkout?handoff=secret-jwt', { handoff: 'secret-jwt' });
    expect(String(spy.mock.calls[0]?.[0])).not.toContain('secret-jwt');
    spy.mockRestore();
  });
});

describe('checkout CSP (L-9)', () => {
  it('locks scripts to the nonce and forbids framing', () => {
    const nonce = generateNonce();
    const csp = buildContentSecurityPolicy(nonce, false);
    expect(csp).toContain(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`);
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("connect-src 'self'");
  });
});
