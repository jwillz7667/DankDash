import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger, sanitizeForLog } from './log.js';

describe('sanitizeForLog', () => {
  it('redacts credential-like keys at any depth', () => {
    const out = sanitizeForLog({
      accessToken: 'a',
      nested: { refreshToken: 'r', ok: 1, deeper: { Authorization: 'Bearer x', handoff: 'h' } },
      list: [{ password: 'p' }],
    });
    expect(out).toEqual({
      accessToken: '[REDACTED]',
      nested: {
        refreshToken: '[REDACTED]',
        ok: 1,
        deeper: { Authorization: '[REDACTED]', handoff: '[REDACTED]' },
      },
      list: [{ password: '[REDACTED]' }],
    });
  });

  it('reduces errors to name/message/code/status', () => {
    const err = Object.assign(new Error('boom'), { code: 'X', status: 502, envelope: { a: 1 } });
    expect(sanitizeForLog({ err })).toEqual({
      err: { name: 'Error', message: 'boom', code: 'X', status: 502 },
    });
  });
});

describe('createLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes one JSON line per call, errors to console.error', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = createLogger('test');
    log.error('failed', { refreshToken: 'secret-value', orderId: 'o-1' });
    log.warn('careful');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const line = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line).toMatchObject({
      level: 'error',
      scope: 'test',
      msg: 'failed',
      orderId: 'o-1',
      refreshToken: '[REDACTED]',
    });
    expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain('secret-value');
  });
});
