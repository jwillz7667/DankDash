import type { NotificationTemplateKey, RenderedNotification } from '../types.js';

/**
 * Template payload contract. Templates are pure functions keyed by a
 * `NotificationTemplateKey`; the payload shape per key is declared in
 * `TemplatePayloads` so callers get a compile error if they enqueue
 * `order.accepted` without an `orderId`. Snapshot tests pin the
 * rendered output so wording changes are reviewable, not silent.
 */
export interface TemplatePayloads {
  // Consumer order lifecycle.
  'order.accepted': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly dispensaryName: string;
    readonly etaMinutes?: number;
    /**
     * Present only for future-dated ("schedule for later") orders — the
     * order's `scheduled_for` as an ISO-8601 instant. When set, the accepted
     * notification confirms the scheduled window instead of an ASAP ETA.
     */
    readonly scheduledForIso?: string;
  };
  'order.prepping': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly dispensaryName: string;
  };
  'order.ready': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly dispensaryName: string;
  };
  'order.driver_assigned': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly driverFirstName: string;
  };
  'order.picked_up': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly driverFirstName: string;
  };
  'order.arriving': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly driverFirstName: string;
    readonly etaMinutes: number;
  };
  'order.arrived': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly driverFirstName: string;
  };
  'order.completed': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly totalCents: number;
  };
  'order.canceled': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly reason: string;
  };
  'order.rejected': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly dispensaryName: string;
    readonly reason: string;
  };
  'payment.failed': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly amountCents: number;
    readonly reason: string;
  };
  'refund.issued': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly amountCents: number;
    readonly reason: string;
  };
  'dispensary.new_nearby': {
    readonly dispensaryId: string;
    readonly dispensaryName: string;
    readonly distanceMiles: number;
  };
  // Driver app.
  'dispatch.offer': {
    readonly offerId: string;
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly dispensaryName: string;
    readonly distanceMiles: number;
    readonly expiresInSeconds: number;
  };
  'dispatch.offer_expired': {
    readonly offerId: string;
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
  };
  'dispatch.canceled': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly reason: string;
  };
  // Vendor portal.
  'vendor.new_order': {
    readonly orderId: string;
    readonly shortCode: string;
    readonly dispensaryName: string;
    readonly totalCents: number;
  };
  'vendor.payout.completed': {
    readonly payoutId: string;
    readonly amountCents: number;
    readonly periodEnd: string;
  };
  'vendor.metrc.reconciliation_discrepancy': {
    readonly dispensaryName: string;
    readonly discrepancyCount: number;
    readonly kinds: ReadonlyArray<string>;
  };
  /** A sale's Metrc receipt failed terminally after the retry ladder (audit H-9). */
  'vendor.metrc.report_failed': {
    readonly dispensaryName: string;
    /** `orders.short_code`. */
    readonly shortCode: string;
    readonly reason: string;
  };
  'vendor.metrc.report_failed_digest': {
    readonly dispensaryName: string;
    /** Every unescalated failure in this batch, including ones not listed. */
    readonly failedCount: number;
    /** The failures to list; the template shows at most the first 20. */
    readonly orders: ReadonlyArray<{ readonly shortCode: string; readonly reason: string }>;
  };
  // Order dispute / support loop.
  'dispute.opened': {
    readonly orderId: string;
    readonly shortCode: string;
    readonly dispensaryName: string;
    /** Customer-selected category label (e.g. "Missing item"). */
    readonly categoryLabel: string;
  };
  'dispute.resolved': {
    readonly orderId: string;
    /** `orders.short_code`, the customer-facing order reference. */
    readonly shortCode: string;
    readonly resolution: 'refund' | 'no_action';
    /** Present only on the refund resolution. */
    readonly refundAmountCents?: number;
  };
  // Account / onboarding.
  'auth.welcome': {
    readonly firstName: string;
  };
  'auth.id_verification_required': {
    readonly reason: string;
  };
  'auth.password_reset': {
    /** The single-use reset code, pre-formatted for display (e.g. `ABCDE-FGHJK`). */
    readonly code: string;
    readonly expiresInMinutes: number;
  };
}

/**
 * Strongly-typed template function. Each entry in the registry takes a
 * payload narrowed to its key and returns one rendered notification per
 * channel it fans out to (e.g. order.arriving renders both push + SMS).
 */
export type Template<TKey extends NotificationTemplateKey> = (
  payload: TemplatePayloads[TKey],
) => ReadonlyArray<RenderedNotification>;

/**
 * Registry mapping every notification key to its renderer. The mapped
 * type uses `Required` over `NotificationTemplateKey` so removing a key
 * from the union without updating the registry is a `tsc` failure, and
 * adding a key to the union without registering a renderer is also a
 * compile error. The registry itself is constructed in `registry.ts`.
 */
export type TemplateRegistry = {
  readonly [K in NotificationTemplateKey]: Template<K>;
};
