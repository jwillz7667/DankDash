import { describe, expect, it } from 'vitest';
import { bankLinkReturnUrl } from './return-url.js';

describe('bankLinkReturnUrl (L-8)', () => {
  it('pins the return URL to the portal origin and the payouts page', () => {
    expect(bankLinkReturnUrl('https://portal.dankdash.com')).toBe(
      'https://portal.dankdash.com/payouts',
    );
    expect(bankLinkReturnUrl('http://localhost:3000')).toBe('http://localhost:3000/payouts');
  });
});
