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
 *   - delivered orders whose driver earnings are still on the held account.
 *
 * Every row is processed in its own try/catch.
 */
import { type Logger } from '@dankdash/config';
import {
  type FailedOrderReversalOutcome,
  type LedgerEntriesRepository,
  type PaymentTransactionsRepository,
} from '@dankdash/db';

export const DEFAULT_REVERSAL_QUIET_MINUTES = 10;
export const DEFAULT_REVERSAL_BATCH_LIMIT = 200;

export interface PaymentReversalJobDeps {
  readonly payments: Pick<PaymentTransactionsRepository, 'listFailedOrderPaymentsNeedingReversal'>;
  readonly ledger: Pick<LedgerEntriesRepository, 'listOrdersWithHeldDriverEarnings'>;
  /** `reverseFailedOrderPayment` bound to the pool and the Aeropay client. */
  readonly reverse: (
    paymentTransactionId: string,
    now: Date,
  ) => Promise<FailedOrderReversalOutcome>;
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
  readonly errors: number;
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

  const work = await deps.payments.listFailedOrderPaymentsNeedingReversal({
    quietBefore: new Date(now.getTime() - quietMinutes * 60_000),
    limit,
  });
  const tally = {
    scanned: 0,
    canceled: 0,
    refunded: 0,
    retryLater: 0,
    noop: 0,
    errors: 0,
    heldAssigned: 0,
    heldErrors: 0,
  };
  for (const item of work) {
    tally.scanned += 1;
    try {
      const outcome = await deps.reverse(item.paymentId, now);
      switch (outcome.kind) {
        case 'canceled':
          tally.canceled += 1;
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
          tally.retryLater += 1;
          log.warn(
            { orderId: item.orderId, paymentId: item.paymentId, outcome: outcome.kind },
            'failed-order payment not yet reversible — retrying next tick',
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

  log.info({ summary: tally }, 'payment reversal sweep complete');
  return tally;
}
