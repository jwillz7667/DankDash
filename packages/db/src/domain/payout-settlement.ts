/**
 * Pure payout-settlement transition logic shared by the two callers that
 * drive a `payouts` row to a terminal state:
 *
 *   1. The API's `PayoutWebhookService` — reacts to Aeropay's
 *      `payout.paid` / `payout.failed` webhooks.
 *   2. The workers' settlement-reconciliation cron — polls Aeropay for
 *      payouts stranded in `processing` when a webhook was never
 *      delivered.
 *
 * Both must apply the *identical* idempotency rule so a late webhook that
 * arrives after reconciliation (or vice-versa) is a no-op rather than a
 * clobber. Extracting the decision here keeps that rule in one place: a
 * row only advances out of `processing`, re-receiving the terminal state
 * it already holds is a benign replay, and any other current state (a
 * contradictory late event) is a conflict the caller logs and drops so a
 * terminal `completed`/`failed` is never regressed.
 *
 * Kept framework-free (no Drizzle, no NestJS) so both the API and the
 * worker — which share no runtime, only `@dankdash/db` — can consume it.
 */
import { PaymentError } from '@dankdash/types';
import { type PayoutStatus } from '../schema/enums.js';

/** The two terminal states a processing payout can settle into. */
export type PayoutTerminalStatus = Extract<PayoutStatus, 'completed' | 'failed'>;

export type PayoutTerminalResolution =
  /** Row is still `processing` — perform the transition to `target`. */
  | { readonly kind: 'apply' }
  /** Row already holds `target` — a duplicate signal; do nothing. */
  | { readonly kind: 'replay' }
  /**
   * Row is in some other state (the opposite terminal, or a
   * pre-dispatch state) — never regress it. The caller logs for manual
   * reconciliation and drops the signal.
   */
  | { readonly kind: 'conflict' };

/**
 * Decide how to reconcile a payout's current persisted status against an
 * observed terminal outcome. Deterministic and side-effect-free — the
 * caller owns the row read and the subsequent write.
 */
export function resolvePayoutTerminalTransition(
  current: PayoutStatus,
  target: PayoutTerminalStatus,
): PayoutTerminalResolution {
  if (current === 'processing') return { kind: 'apply' };
  if (current === target) return { kind: 'replay' };
  return { kind: 'conflict' };
}

/**
 * The `period_start` / `period_end` instants sent to Aeropay with a payout.
 * Derived only from the persisted row so every dispatch of the same payout —
 * the first attempt, the cashout gateway, and the stale-pending sweeper's
 * retry — sends an identical body under the same `payout:<id>` idempotency
 * key (M-26). The values are informational upstream; UTC midnight of each
 * stored date keeps them deterministic without a timezone dependency here.
 */
export function payoutUpstreamWindow(payout: {
  readonly periodStart: string;
  readonly periodEnd: string;
}): { readonly periodStart: Date; readonly periodEnd: Date } {
  return {
    periodStart: new Date(`${payout.periodStart}T00:00:00.000Z`),
    periodEnd: new Date(`${payout.periodEnd}T00:00:00.000Z`),
  };
}

const DEFINITIVE_REJECTION_CODES: ReadonlySet<string> = new Set([
  'PAYMENT_DECLINED',
  'PAYMENT_METHOD_INVALID',
  'PAYMENT_AMOUNT_MISMATCH',
]);

/** HTTP statuses that, on a REPEATED idempotency key, may be a key conflict. */
const RETRY_CONFLICT_STATUSES: ReadonlySet<number> = new Set([409, 422]);

/**
 * True when a provider error proves the provider did NOT move the money (a
 * 402/404/422-class rejection of a payout or a refund). Anything else — a
 * timeout, a 5xx, a malformed response — is indeterminate: the payout or
 * refund may exist upstream, so the row must stay `pending` and be retried
 * with the same idempotency key, never failed (and, for payouts, released),
 * which would let the next run move the same money under a new key (Workers
 * M-26 / Payments L1 / H-10).
 *
 * `retriedKey`: the idempotency key was (or may have been) sent before. A 409
 * or 422 then may be the provider refusing a key reused with a different
 * body rather than a rejection of the money movement, so it is treated as
 * indeterminate too.
 */
export function isDefinitiveProviderRejection(
  err: unknown,
  opts: { readonly retriedKey?: boolean } = {},
): boolean {
  if (!(err instanceof PaymentError) || !DEFINITIVE_REJECTION_CODES.has(err.code)) return false;
  if (opts.retriedKey === true) {
    const status = err.details['status'];
    if (typeof status === 'number' && RETRY_CONFLICT_STATUSES.has(status)) return false;
  }
  return true;
}

/** Payout-dispatch spelling of {@link isDefinitiveProviderRejection}. */
export function isDefinitivePayoutRejection(
  err: unknown,
  opts: { readonly retriedKey?: boolean } = {},
): boolean {
  return isDefinitiveProviderRejection(err, opts);
}
