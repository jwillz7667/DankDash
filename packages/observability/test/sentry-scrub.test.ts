/**
 * Sentry scrubber (audit L-16). The scrubber shares its key list with the
 * pino redaction list in `@dankdash/config`, so these tests assert both the
 * structural removals (bodies, cookies, query strings) and the key-driven
 * censoring at depth.
 */
import { SENSITIVE_LEAF_KEYS } from '@dankdash/config';
import { describe, expect, it } from 'vitest';
import {
  isSensitiveKey,
  scrubSentryEvent,
  scrubValue,
  SENTRY_CENSOR,
} from '../src/errors/scrub.js';

describe('scrubSentryEvent', () => {
  it('drops request bodies, cookies and query strings', () => {
    const out = scrubSentryEvent({
      request: {
        url: 'https://api.example/v1/auth/login',
        method: 'POST',
        data: { email: 'a@b.c', password: 'hunter2' },
        cookies: { dd_checkout: 'sess' },
        query_string: 'handoff=secret',
        headers: { 'content-type': 'application/json' },
      },
    });
    expect(out.request).toEqual({
      url: 'https://api.example/v1/auth/login',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
  });

  it('censors authorization, cookie and signature headers', () => {
    const out = scrubSentryEvent({
      request: {
        headers: {
          Authorization: 'Bearer abc',
          cookie: 'sid=1',
          'set-cookie': 'sid=2',
          'x-hmac-signature': 'sig',
          'persona-signature': 'psig',
          'user-agent': 'curl',
        },
      },
    });
    expect(out.request?.headers).toEqual({
      Authorization: SENTRY_CENSOR,
      cookie: SENTRY_CENSOR,
      'set-cookie': SENTRY_CENSOR,
      'x-hmac-signature': SENTRY_CENSOR,
      'persona-signature': SENTRY_CENSOR,
      'user-agent': 'curl',
    });
  });

  it('keeps only the user id', () => {
    const out = scrubSentryEvent({
      user: { id: 'u1', email: 'a@b.c', ip_address: '1.2.3.4' },
    });
    expect(out.user).toEqual({ id: 'u1' });
  });

  it('censors Restricted keys deep inside extra and contexts', () => {
    const out = scrubSentryEvent({
      extra: {
        requestId: 'r1',
        err: { details: { evaluation: { results: [{ details: { dateOfBirth: '1990-01-01' } }] } } },
      },
      contexts: { payout: { aeropay_account_ref: 'acct', amountCents: 100 } },
    });
    expect(out.extra).toEqual({
      requestId: 'r1',
      err: { details: { evaluation: { results: [{ details: { dateOfBirth: SENTRY_CENSOR } }] } } },
    });
    expect(out.contexts).toEqual({
      payout: { aeropay_account_ref: SENTRY_CENSOR, amountCents: 100 },
    });
  });

  it('scrubs breadcrumb data and exception mechanism data', () => {
    const out = scrubSentryEvent({
      breadcrumbs: [{ message: 'http', data: { token: 't', url: '/x' } }, { message: 'plain' }],
      exception: {
        values: [{ type: 'Error', mechanism: { type: 'generic', data: { secretBase32: 'JBSW' } } }],
      },
    });
    expect(out.breadcrumbs).toEqual([
      { message: 'http', data: { token: SENTRY_CENSOR, url: '/x' } },
      { message: 'plain' },
    ]);
    expect(out.exception?.values?.[0]?.mechanism?.data).toEqual({ secretBase32: SENTRY_CENSOR });
  });
});

describe('query-string tokens', () => {
  it('keeps no trace of a query-string token anywhere in the event', () => {
    const out = scrubSentryEvent({
      message: 'GET https://api.example/x?token=secret failed',
      request: {
        url: 'https://api.example/x?token=secret#frag',
        method: 'GET',
        query_string: 'token=secret',
      },
      breadcrumbs: [
        {
          category: 'http',
          message: 'GET /x?token=secret',
          data: {
            url: 'https://api.example/x?token=secret',
            'http.query': '?token=secret',
            'http.fragment': '#secret',
            method: 'GET',
          },
        },
        { category: 'navigation', data: { from: '/a?token=secret', to: '/b?token=secret' } },
      ],
      exception: {
        values: [{ type: 'Error', value: 'fetch https://api.example/x?token=secret: 500' }],
      },
    });
    expect(JSON.stringify(out)).not.toContain('secret');
    expect(out.request?.url).toBe('https://api.example/x');
    expect(out.breadcrumbs?.[0]?.data).toEqual({ url: 'https://api.example/x', method: 'GET' });
    expect(out.breadcrumbs?.[1]?.data).toEqual({ from: '/a', to: '/b' });
    expect(out.exception?.values?.[0]?.value).toBe(
      `fetch https://api.example/x?${SENTRY_CENSOR} 500`,
    );
  });

  it('leaves prose question marks alone', () => {
    const out = scrubSentryEvent({ message: 'is the order ready? yes' });
    expect(out.message).toBe('is the order ready? yes');
  });
});

describe('isSensitiveKey', () => {
  it('matches every pino leaf key regardless of casing or separators', () => {
    for (const key of SENSITIVE_LEAF_KEYS) {
      expect(isSensitiveKey(key)).toBe(true);
      expect(isSensitiveKey(key.toUpperCase())).toBe(true);
    }
    expect(isSensitiveKey('DATE-OF-BIRTH')).toBe(true);
    expect(isSensitiveKey('orderId')).toBe(false);
  });
});

describe('scrubValue', () => {
  it('survives cycles', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a['self'] = a;
    expect(scrubValue(a)).toEqual({ name: 'a', self: '[Circular]' });
  });
});
