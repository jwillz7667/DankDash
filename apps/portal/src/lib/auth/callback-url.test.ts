import { describe, expect, it } from 'vitest';
import { DEFAULT_CALLBACK_PATH, isSafeCallbackPath, sanitizeCallbackPath } from './callback-url.js';

describe('sanitizeCallbackPath (H-17)', () => {
  it.each(['/dashboard', '/orders/abc?tab=items', '/analytics/sales?from=x#top', '/'])(
    'accepts the same-origin path %s',
    (value) => {
      expect(sanitizeCallbackPath(value)).toBe(value);
    },
  );

  it.each([
    'javascript:alert(document.cookie)',
    'JaVaScRiPt:alert(1)',
    'https://evil.example/phish',
    '//evil.example/phish',
    '/\\evil.example',
    '/x\\..\\evil',
    '\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    ' /dashboard',
    'dashboard',
    'data:text/html,<script>alert(1)</script>',
    '',
    `/${'a'.repeat(3000)}`,
  ])('rejects %j and falls back to the dashboard', (value) => {
    expect(isSafeCallbackPath(value)).toBe(false);
    expect(sanitizeCallbackPath(value)).toBe(DEFAULT_CALLBACK_PATH);
  });

  it('rejects non-string inputs (array-form search params)', () => {
    expect(sanitizeCallbackPath(['/orders'])).toBe(DEFAULT_CALLBACK_PATH);
    expect(sanitizeCallbackPath(undefined)).toBe(DEFAULT_CALLBACK_PATH);
  });

  it('honours a caller-supplied fallback', () => {
    expect(sanitizeCallbackPath('//evil', '/two-factor')).toBe('/two-factor');
  });
});
