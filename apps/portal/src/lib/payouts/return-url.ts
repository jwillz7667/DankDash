/** Where Aeropay sends the operator back after the hosted bank-link flow. */
export const BANK_LINK_RETURN_PATH = '/payouts';

export function bankLinkReturnUrl(portalOrigin: string): string {
  return new URL(BANK_LINK_RETURN_PATH, portalOrigin).toString();
}
