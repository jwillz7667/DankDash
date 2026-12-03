/**
 * Where Aeropay may send a user back after a hosted bank-link flow (L-22).
 *
 * The `returnUrl` arrives in the request body, so without a check any
 * authenticated caller could make Aeropay redirect to an arbitrary site
 * (an open redirect wearing Aeropay's and DankDash's branding). Each link
 * surface has exactly one legitimate landing page:
 *
 *   - consumer and driver links: checkout-web's `/payment-methods/linked`
 *     page on the `CHECKOUT_BASE_URL` origin (both iOS apps read
 *     `DANKDASH_PAYMENT_LINK_RETURN_URL`, which points there);
 *   - dispensary links: the vendor portal's `/payouts` page on the
 *     `PORTAL_BASE_URL` origin (`apps/portal/src/lib/payouts/return-url.ts`).
 *
 * Production accepts https on the configured origin only. Outside
 * production, http or https on localhost / 127.0.0.1 (any port) is also
 * accepted so local builds can point at a dev server. Anything else is a
 * 422 `VALIDATION_FAILED`.
 *
 * The check needs configuration, so it lives here rather than in the static
 * zod DTOs (which still enforce an absolute URL); the controllers apply it
 * before calling the services.
 */
import { ConfigError, ValidationError } from '@dankdash/types';

export const CHECKOUT_BANK_LINK_RETURN_PATH = '/payment-methods/linked';
export const PORTAL_BANK_LINK_RETURN_PATH = '/payouts';

export const BANK_LINK_RETURN_URL_POLICY = Symbol.for('BANK_LINK_RETURN_URL_POLICY');

export interface BankLinkReturnUrlPolicyConfig {
  readonly checkoutBaseUrl: string;
  readonly portalBaseUrl: string;
  readonly nodeEnv: string;
}

const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);

export class BankLinkReturnUrlPolicy {
  private readonly checkoutOrigin: string;
  private readonly portalOrigin: string;
  private readonly allowLocalhost: boolean;

  constructor(config: BankLinkReturnUrlPolicyConfig) {
    this.checkoutOrigin = configuredOrigin('CHECKOUT_BASE_URL', config.checkoutBaseUrl);
    this.portalOrigin = configuredOrigin('PORTAL_BASE_URL', config.portalBaseUrl);
    this.allowLocalhost = config.nodeEnv !== 'production';
  }

  /** Consumer and driver bank links: checkout-web's linked page. */
  checkoutReturnUrl(raw: string): string {
    return this.check(raw, this.checkoutOrigin, CHECKOUT_BANK_LINK_RETURN_PATH);
  }

  /** Dispensary bank links: the vendor portal's payouts page. */
  portalReturnUrl(raw: string): string {
    return this.check(raw, this.portalOrigin, PORTAL_BANK_LINK_RETURN_PATH);
  }

  private check(raw: string, origin: string, path: string): string {
    const url = URL.canParse(raw) ? new URL(raw) : null;
    if (url !== null && this.isAllowed(url, origin, path)) return raw;
    throw new ValidationError('returnUrl is not an allowed bank-link return page', {
      field: 'returnUrl',
      expectedOrigin: origin,
      expectedPath: path,
    });
  }

  private isAllowed(url: URL, origin: string, path: string): boolean {
    if (url.username !== '' || url.password !== '' || url.pathname !== path) return false;
    if (url.protocol === 'https:' && url.origin === origin) return true;
    return (
      this.allowLocalhost &&
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      LOCAL_HOSTNAMES.has(url.hostname)
    );
  }
}

function configuredOrigin(variable: string, value: string): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new ConfigError('CONFIG_INVALID', `${variable} must be an http(s) URL`, { variable });
  }
  return url.origin;
}
