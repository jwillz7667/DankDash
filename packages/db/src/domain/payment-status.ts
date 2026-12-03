/**
 * Forward-only lifecycle for `payment_transactions.status` (M-9).
 *
 * Aeropay delivers webhooks at least once and not necessarily in order, and
 * several writers (webhooks, refunds, the failed-order reversal listener and
 * its sweeper) race on the same row. Every status write is therefore a
 * compare-and-set: the UPDATE only applies when the row currently holds one of
 * the target's allowed predecessors. A late or duplicate event loses the race
 * cleanly (the UPDATE matches zero rows) instead of regressing a terminal
 * state, e.g. `authorized` overwriting `settled`.
 *
 *   initiated ─► authorized ─► settled ─► partially_refunded ─► refunded
 *        │            │                         └────────────────►┘
 *        └────────────┴─► failed / canceled
 *
 * `initiated → settled` is allowed because Aeropay may collapse authorize and
 * settle into one event. `partially_refunded → partially_refunded` is allowed
 * so a second partial refund can re-stamp the row.
 */
import { type PaymentStatus } from '../schema/enums.js';

export const PAYMENT_STATUS_PREDECESSORS: Readonly<
  Record<PaymentStatus, readonly PaymentStatus[]>
> = {
  initiated: [],
  authorized: ['initiated'],
  settled: ['initiated', 'authorized'],
  failed: ['initiated', 'authorized'],
  canceled: ['initiated', 'authorized'],
  partially_refunded: ['settled', 'partially_refunded'],
  refunded: ['settled', 'partially_refunded'],
};

/** True when a row in `from` may move to `to` under the forward-only rule. */
export function canAdvancePaymentStatus(from: PaymentStatus, to: PaymentStatus): boolean {
  return PAYMENT_STATUS_PREDECESSORS[to].includes(from);
}

/**
 * Order states in which the customer never received the goods and the charge
 * must be voided (before settlement) or refunded (after). Mirrors the failed
 * terminal states of the order machine; kept here because `@dankdash/db` sits
 * below `@dankdash/orders` in the build graph.
 */
export const FAILED_TERMINAL_ORDER_STATUSES = [
  'payment_failed',
  'rejected',
  'canceled',
  'dispatch_failed',
  'returned_to_store',
] as const;

export type FailedTerminalOrderStatus = (typeof FAILED_TERMINAL_ORDER_STATUSES)[number];

export function isFailedTerminalOrderStatus(status: string): status is FailedTerminalOrderStatus {
  return (FAILED_TERMINAL_ORDER_STATUSES as readonly string[]).includes(status);
}
