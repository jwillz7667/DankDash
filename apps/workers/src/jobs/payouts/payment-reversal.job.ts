/**
 * Failed-order reversal sweeper (H-10) and held-driver-earnings backstop
 * (Payments M9).
 *
 * The API's PaymentReversalListener reacts to `OrderTransitionedEvent`
 * post-commit: it voids or refunds the payment of an order that ended in a
 * failed terminal state, and moves held driver earnings to the delivering
 * driver. An in-process event can be lost (process restart between commit and
 * emit, Aeropay outage during the listener, a payment that settles days after
 * the order was canceled). This cron finds what is still owed and applies the
 * SAME shared functions from @dankdash/db (`reverseFailedOrderPayment`,
 * `assignHeldDriverEarnings`), which are idempotent under the payment row
 * lock, so racing the listener is harmless.
 *
 * Work lists:
 *   - payments of orders in canceled / rejected / payment_failed /
 *     dispatch_failed / returned_to_store, quiet for {@link quietMinutes}
 *     (so the listener gets the first attempt), that are still uncanceled
 *     (`initiated` / `authorized`) or settled with refunds that do not cover
 *     the charge;
 *   - pending refunds whose provider call had an unknown outcome (a timeout or
 *     5xx, H-10), and automatic refunds whose process died before the call.
 *     Each is finalized again under its OWN id, so the provider sees the same
 *     `refund:<id>` idempotency key and a refund that already executed is
 *     coalesced rather than repeated. A staff refund still waiting for admin
 *     approval is never picked up;
 *   - delivered orders whose driver earnings sit on the held account or on a
 *     driver who dropped the order (Payments M9).
 *
 * The first two lists are keyset-paginated and walked page by page (capped at
 * {@link MAX_PAGES_PER_TICK}), so rows that keep failing at the head of a list
 * cannot starve the rows behind them (Workers L1). Every row is processed in
 * its own try/catch.
 */
import { type Logger } from '@dankdash/config';
import {
  type FailedOrderReversalCursor,
  type FailedOrderReversalOutcome,
  type LedgerEntriesRepository,
  type PaymentTransactionsRepository,
  type RefundRetryOutcome,
  type RefundsRepository,
} from '@dankdash/db';

export const DEFAULT_REVERSAL_QUIET_MINUTES = 10;
export const DEFAULT_REVERSAL_BATCH_LIMIT = 200;
/** Upper bound on pages walked per list per tick; the next tick resumes. */
export const MAX_PAGES_PER_TICK = 50;

export interface PaymentReversalJobDeps {
  readonly payments: Pick<PaymentTransactionsRepository, 'listFailedOrderPaymentsNeedingReversal'>;
  readonly refunds: Pick<RefundsRepository, 'listRetryablePending'>;
  readonly ledger: Pick<LedgerEntriesRepository, 'listOrdersWithHeldDriverEarnings'>;
  /** `reverseFailedOrderPayment` bound to the pool and the Aeropay client. */
  readonly reverse: (
    paymentTransactionId: string,
    now: Date,
  ) => Promise<FailedOrderReversalOutcome>;
  /** `retryPendingRefund` bound to the pool and the Aeropay client. */
  readonly retryRefund: (refundId: string, now: Date) => Promise<RefundRetryOutcome>;
  /** `assignHeldDriverEarnings` bound to the pool. */
  readonly assignHeld: (orderId: string, now: Date) => Promise<number>;
  readonly logger: Logger;
  readonly quietMinutes?: number;
  readonly batchLimit?: number;
}

export interface PaymentReversalJobSummary {
  readonly scanned: number;
  readonly canceled: number;
  readonly refunded: number;
  readonly retryLater: number;
  readonly noop: number;
  readonly rejected: number;
  readonly errors: number;
  readonly refundRetries: {
    readonly scanned: number;
    readonly completed: number;
    readonly stillPending: number;
    readonly rejected: number;
    readonly errors: number;
  };
  readonly heldAssigned: number;
  readonly heldErrors: number;
}

export async function runPaymentReversalJob(input: {
  readonly now: Date;
  readonly deps: PaymentReversalJobDeps;
}): Promise<PaymentReversalJobSummary> {
  const { now, deps } = input;
  const log = deps.logger.child({ job: 'payment-reversal' });
  const quietMinutes = deps.quietMinutes ?? DEFAULT_REVERSAL_QUIET_MINUTES;
  const limit = deps.batchLimit ?? DEFAULT_REVERSAL_BATCH_LIMIT;
  const quietBefore = new Date(now.getTime() - quietMinutes * 60_000);

  const tally = {
    scanned: 0,
    canceled: 0,
    refunded: 0,
    retryLater: 0,
    noop: 0,
    rejected: 0,
    errors: 0,
    heldAssigned: 0,
    heldErrors: 0,
  };
  let after: FailedOrderReversalCursor | null = null;
  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const work = await deps.payments.listFailedOrderPaymentsNeedingReversal({
      quietBefore,
      limit,
      after,
      now,
    });
    for (const item of work) {
      tally.scanned += 1;
      try {
        const outcome = await deps.reverse(item.paymentId, now);
        switch (outcome.kind) {
          case 'canceled':
            tally.canceled += 1;
            break;
          case 'pending_charge_outcome_unknown':
            // Nothing moved here: Aeropay may still hold the payment, and
            // its webhooks reverse it once they match the row by order_ref.
            tally.noop += 1;
            log.warn(
              { orderId: item.orderId, paymentId: item.paymentId },
              'stale pending checkout charge failed as outcome unknown; a late Aeropay payment for it is reversed by order_ref',
            );
            break;
          case 'refunded':
            tally.refunded += 1;
            log.info(
              {
                orderId: item.orderId,
                paymentId: item.paymentId,
                refundId: outcome.refund.id,
                amountCents: outcome.refund.amountCents,
              },
              'failed order refunded by sweeper',
            );
            break;
          case 'cancel_failed':
          case 'cancel_raced':
          case 'charge_in_flight':
          case 'refund_pending':
            tally.retryLater += 1;
            log.warn(
              { orderId: item.orderId, paymentId: item.paymentId, outcome: outcome.kind },
              'failed-order payment not yet reversed — retrying next tick',
            );
            break;
          case 'refund_rejected':
            tally.rejected += 1;
            log.error(
              { orderId: item.orderId, paymentId: item.paymentId, refundId: outcome.refundId },
              'ALERT payment.automatic_refund_rejected: provider refused the failed-order refund; flagged for review',
            );
            break;
          case 'order_not_failed':
          case 'not_reversible':
          case 'nothing_to_refund':
            tally.noop += 1;
            break;
        }
      } catch (err) {
        tally.errors += 1;
        log.error(
          {
            orderId: item.orderId,
            paymentId: item.paymentId,
            err: err instanceof Error ? err.message : String(err),
          },
          'failed-order reversal errored — retrying next tick',
        );
      }
    }
    const last = work[work.length - 1];
    if (last === undefined || work.length < limit) break;
    after = last;
  }

  const refundRetries = await retryPendingRefunds(deps, now, quietBefore, limit, log);

  const held = await deps.ledger.listOrdersWithHeldDriverEarnings(limit);
  for (const { orderId } of held) {
    try {
      if ((await deps.assignHeld(orderId, now)) > 0) tally.heldAssigned += 1;
    } catch (err) {
      tally.heldErrors += 1;
      log.error(
        { orderId, err: err instanceof Error ? err.message : String(err) },
        'held driver earnings assignment failed',
      );
    }
  }

  const summary: PaymentReversalJobSummary = { ...tally, refundRetries };
  log.info({ summary }, 'payment reversal sweep complete');
  return summary;
}

async function retryPendingRefunds(
  deps: PaymentReversalJobDeps,
  now: Date,
  createdBefore: Date,
  limit: number,
  log: Logger,
): Promise<PaymentReversalJobSummary['refundRetries']> {
  const tally = { scanned: 0, completed: 0, stillPending: 0, rejected: 0, errors: 0 };
  let after: { readonly createdAt: Date; readonly id: string } | null = null;
  for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
    const rows = await deps.refunds.listRetryablePending({ createdBefore, limit, after });
    for (const refund of rows) {
      tally.scanned += 1;
      try {
        const outcome = await deps.retryRefund(refund.id, now);
        switch (outcome.kind) {
          case 'completed':
            tally.completed += 1;
            log.info(
              { refundId: refund.id, orderId: refund.orderId, amountCents: refund.amountCents },
              'pending refund completed by retry sweep',
            );
            break;
          case 'still_pending':
            tally.stillPending += 1;
            log.warn(
              { refundId: refund.id, orderId: refund.orderId, error: outcome.error },
              'pending refund outcome still unknown — retrying next tick',
            );
            break;
          case 'rejected':
            tally.rejected += 1;
            log.error(
              { refundId: refund.id, orderId: refund.orderId, automatic: outcome.automatic },
              'ALERT payment.refund_rejected: provider refused a pending refund on retry',
            );
            break;
          case 'not_pending':
            break;
        }
      } catch (err) {
        tally.errors += 1;
        log.error(
          {
            refundId: refund.id,
            orderId: refund.orderId,
            err: err instanceof Error ? err.message : String(err),
          },
          'pending refund retry errored — retrying next tick',
        );
      }
    }
    const last = rows[rows.length - 1];
    if (last === undefined || rows.length < limit) break;
    after = last;
  }
  return tally;
}
