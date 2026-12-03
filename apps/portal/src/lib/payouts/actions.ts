'use server';

/**
 * Next.js server action for the payout bank-link surface. Builds a
 * request-scoped `ApiClient` from the Auth.js session and proxies to the
 * typed call in `lib/api/vendor-payouts.ts`. The payouts page passes this
 * to the bank-account panel via the `PayoutBankActions` interface — the
 * access token never leaves the server runtime; only the one-time hosted
 * Aeropay URL crosses back to the browser.
 *
 * Same rationale as `lib/settings/actions.ts`: server actions get full
 * Auth.js refresh semantics for free, and `buildServerApiClient` enforces
 * the "no-dispensary-context → typed error" guard so a stray click during
 * an unsupported state surfaces as a typed error, not a 500.
 *
 * NOTE: Next.js 15 server-action files restrict top-level exports to async
 * functions. Error types live in `actions-errors.ts`.
 */
import { headers } from 'next/headers';
import { MANAGER_STAFF_ROLES, vendorActionClient } from '../actions/guard.js';
import { startVendorBankLink, type StartDispensaryBankLinkResult } from '../api/vendor-payouts.js';
import { configuredAuthUrl, resolvePortalOrigin } from '../portal-origin.js';
import { NoDispensaryContextError } from './actions-errors.js';
import { bankLinkReturnUrl } from './return-url.js';
import type { ApiClient } from '../api/client.js';

async function authedClient(): Promise<ApiClient> {
  return vendorActionClient({
    staffRoles: MANAGER_STAFF_ROLES,
    noContextError: () => new NoDispensaryContextError(),
  });
}

/**
 * L-8: the Aeropay return URL is an off-origin redirect target, so it is
 * built here from the portal's own origin and never taken from the
 * browser.
 */
export async function startBankLinkAction(): Promise<StartDispensaryBankLinkResult> {
  const client = await authedClient();
  const origin = resolvePortalOrigin({
    authUrl: configuredAuthUrl(),
    headers: await headers(),
  });
  return startVendorBankLink(client, bankLinkReturnUrl(origin));
}
