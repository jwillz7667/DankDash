import { ValidationError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  BankLinkReturnUrlPolicy,
  CHECKOUT_BANK_LINK_RETURN_PATH,
  PORTAL_BANK_LINK_RETURN_PATH,
} from './bank-link-return-url.policy.js';

const PROD = new BankLinkReturnUrlPolicy({
  checkoutBaseUrl: 'https://app.dankdash.com/checkout',
  portalBaseUrl: 'https://dankdash.business',
  nodeEnv: 'production',
});
const DEV = new BankLinkReturnUrlPolicy({
  checkoutBaseUrl: 'https://app.dankdash.com',
  portalBaseUrl: 'https://dankdash.business',
  nodeEnv: 'development',
});

function rejection(fn: () => unknown): ValidationError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ValidationError) return err;
    throw err;
  }
  throw new ValidationError('expected a rejection');
}

describe('BankLinkReturnUrlPolicy', () => {
  it('pins the return paths the clients use', () => {
    expect(CHECKOUT_BANK_LINK_RETURN_PATH).toBe('/payment-methods/linked');
    expect(PORTAL_BANK_LINK_RETURN_PATH).toBe('/payouts');
  });

  it('accepts the checkout-web linked page on the CHECKOUT_BASE_URL origin', () => {
    expect(PROD.checkoutReturnUrl('https://app.dankdash.com/payment-methods/linked')).toBe(
      'https://app.dankdash.com/payment-methods/linked',
    );
  });

  it('accepts the portal payouts page on the portal origin', () => {
    expect(PROD.portalReturnUrl('https://dankdash.business/payouts')).toBe(
      'https://dankdash.business/payouts',
    );
  });

  it.each([
    ['another origin', 'https://evil.example/payment-methods/linked'],
    ['a look-alike subdomain', 'https://app.dankdash.com.evil.example/payment-methods/linked'],
    ['plain http on the right host', 'http://app.dankdash.com/payment-methods/linked'],
    ['another path', 'https://app.dankdash.com/payouts'],
    ['a path prefix', 'https://app.dankdash.com/payment-methods/linked/extra'],
    ['embedded credentials', 'https://user:pw@app.dankdash.com/payment-methods/linked'],
    ['a non-URL', 'not a url'],
    ['a custom scheme', 'dankdash://payment-methods/linked'],
    ['localhost in production', 'http://localhost:3002/payment-methods/linked'],
  ])('rejects a checkout return URL on %s with 422 VALIDATION_FAILED', (_label, url) => {
    const err = rejection(() => PROD.checkoutReturnUrl(url));
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.statusCode).toBe(422);
    expect(err.details).toMatchObject({ field: 'returnUrl' });
  });

  it.each([
    ['the checkout origin', 'https://app.dankdash.com/payouts'],
    ['another path', 'https://dankdash.business/settings'],
    ['plain http', 'http://dankdash.business/payouts'],
  ])('rejects a portal return URL on %s', (_label, url) => {
    expect(rejection(() => PROD.portalReturnUrl(url)).code).toBe('VALIDATION_FAILED');
  });

  it('allows http and https localhost outside production, on the right path only', () => {
    expect(DEV.checkoutReturnUrl('http://localhost:3002/payment-methods/linked')).toBe(
      'http://localhost:3002/payment-methods/linked',
    );
    expect(DEV.checkoutReturnUrl('https://127.0.0.1:3002/payment-methods/linked')).toBe(
      'https://127.0.0.1:3002/payment-methods/linked',
    );
    expect(DEV.portalReturnUrl('http://localhost:3000/payouts')).toBe(
      'http://localhost:3000/payouts',
    );
    expect(rejection(() => DEV.checkoutReturnUrl('http://localhost:3002/payouts')).code).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      rejection(() => DEV.checkoutReturnUrl('http://192.168.1.4:3002/payment-methods/linked')).code,
    ).toBe('VALIDATION_FAILED');
  });

  it('refuses a configured base URL that is not http(s)', () => {
    expect(
      () =>
        new BankLinkReturnUrlPolicy({
          checkoutBaseUrl: 'ftp://app.dankdash.com',
          portalBaseUrl: 'https://dankdash.business',
          nodeEnv: 'production',
        }),
    ).toThrow(/CHECKOUT_BASE_URL/u);
  });
});
