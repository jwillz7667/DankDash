/**
 * Money movements shared by the API and the workers.
 *
 * Both processes must move money the same way: the API's refund endpoints,
 * dispute resolution and post-commit order listener, and the workers' sweepers
 * that catch whatever the listener missed. Keeping one implementation here (the
 * one package both depend on) means a refund finalized by a vendor click and a
 * refund finalized by the 03:00 sweeper write identical ledger legs under
 * identical locks.
 *
 * The provider is reached through `PaymentReversalGateway`, a structural port
 * the Aeropay client satisfies, so this package stays free of HTTP concerns.
 *
 * Locking: every function that reads a refunded total or writes ledger legs for
 * a payment does so inside a transaction that first takes `SELECT … FOR UPDATE`
 * on the payment row (`PaymentTransactionsRepository.lockById` / `lockForOrder`).
 * That one lock serialises refund creation, refund finalization, settlement and
 * held-tip assignment for an order.
 */
import { ConflictError, PaymentError, RepositoryError } from '@dankdash/types';
import { type Database } from '../client.js';
import { isFailedTerminalOrderStatus } from '../domain/payment-status.js';
import { isDefinitiveProviderRejection } from '../domain/payout-settlement.js';
import { buildRefundLedgerEntries, priorRefundedFromLedger } from '../domain/refund-ledger.js';
import { OrdersRepository } from '../repositories/orders.repo.js';
import {
  CHECKOUT_CHARGE_TIMEOUT_MS,
  CHECKOUT_PENDING_PROVIDER_REF_PREFIX,
  LedgerEntriesRepository,
  PaymentTransactionsRepository,
  PayoutsRepository,
  RefundsRepository,
} from '../repositories/payments.repo.js';
import { type PayoutRecipient } from '../schema/enums.js';
import { type Order } from '../schema/orders.js';
import { type PaymentTransaction, type Payout, type Refund } from '../schema/payments.js';

/** The two provider calls a reversal needs. `AeropayClient` satisfies it. */
export interface PaymentReversalGateway {
  refundPayment(input: {
    readonly paymentId: string;
    readonly amountCents: number;
    readonly reasonCode: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly id: string }>;
  cancelPayment(paymentId: string): Promise<{ readonly id: string }>;
}

export interface PaymentFlowDeps {
  readonly db: Database;
  readonly gateway: PaymentReversalGateway;
}

export type FinalizeRefundOutcome =
  | { readonly kind: 'completed'; readonly refund: Refund; readonly order: Order }
  /** Another finalizer (or an earlier attempt) already moved the refund out of `pending`. */
  | { readonly kind: 'not_pending'; readonly refund: Refund };

const REFUNDABLE: ReadonlySet<PaymentTransaction['status']> = new Set([
  'settled',
  'partially_refunded',
]);

/**
 * Pick the payment row on an order that still has refundable principal.
 * An order normally has one payment row; rows are ordered newest first.
 */
export function findRefundablePayment(
  rows: readonly PaymentTransaction[],
): PaymentTransaction | null {
  return rows.find((t) => REFUNDABLE.has(t.status)) ?? null;
}

/**
 * Move a `pending` refund to `completed`: stamp the attempt, call the provider
 * (outside any transaction, idempotency key `refund:<id>` so a retry
 * coalesces upstream), then, under the payment row lock, compare-and-set the
 * refund to `completed`, write the proportional reversal legs (M-8) and
 * advance the payment row.
 *
 * Provider errors (H-10):
 *   - a definitive rejection (402/404/422-class, see
 *     `isDefinitiveProviderRejection`) proves no money moved: the refund is
 *     marked `failed` (compare-and-set) and a 402 PaymentError is thrown;
 *   - anything else (timeout, 5xx, malformed response) is indeterminate: the
 *     refund may have executed upstream, so it stays `pending` and a 502
 *     PaymentError is thrown. The attempt stamp makes it eligible for the
 *     workers' refund retry sweep, which finalizes the SAME refund id and so
 *     sends the SAME idempotency key; a refund is never re-created under a
 *     new key while its first attempt may have succeeded.
 *
 * A refund that is no longer `pending` is reported as `not_pending` without
 * touching the provider, which is what makes a second concurrent approve, or a
 * sweeper retry, harmless.
 */
export async function finalizeRefund(
  deps: PaymentFlowDeps,
  refundId: string,
  now: Date = new Date(),
): Promise<FinalizeRefundOutcome> {
  const refunds = new RefundsRepository(deps.db);
  const refund = await refunds.findById(refundId);
  if (refund === null) {
    throw new RepositoryError(`finalizeRefund: refund ${refundId} not found`);
  }
  if (refund.status !== 'pending') return { kind: 'not_pending', refund };

  const payments = new PaymentTransactionsRepository(deps.db);
  const payment = findRefundablePayment(await payments.listForOrder(refund.orderId));
  if (payment === null) {
    await refunds.transitionStatus(refund.id, 'pending', 'failed');
    throw new ConflictError(
      'NO_REFUNDABLE_PAYMENT',
      'order has no settled payment that can be refunded',
      { refundId: refund.id, orderId: refund.orderId },
    );
  }

  // An earlier attempt may have sent this key already; a 409/422 on it is
  // then possibly a key conflict, not a refusal.
  const retriedKey = refund.finalizeAttemptedAt !== null;
  const stamped = await refunds.markFinalizeAttempt(refund.id, now);
  if (stamped === null) {
    const current = await refunds.findById(refund.id);
    if (current === null) {
      throw new RepositoryError(`finalizeRefund: refund ${refund.id} vanished mid-finalize`);
    }
    return { kind: 'not_pending', refund: current };
  }

  let upstreamId: string;
  try {
    const upstream = await deps.gateway.refundPayment({
      paymentId: payment.providerRef,
      amountCents: refund.amountCents,
      reasonCode: refund.reasonCode,
      idempotencyKey: `refund:${refund.id}`,
    });
    upstreamId = upstream.id;
  } catch (cause) {
    if (isDefinitiveProviderRejection(cause, { retriedKey })) {
      await refunds.transitionStatus(refund.id, 'pending', 'failed');
      throw new PaymentError(
        'PAYMENT_DECLINED',
        `provider refused refund ${refund.id}`,
        { refundId: refund.id, paymentTransactionId: payment.id, refundStatus: 'failed' },
        402,
        cause,
      );
    }
    throw new PaymentError(
      'PAYMENT_PROVIDER_UNAVAILABLE',
      `provider refund outcome unknown for refund ${refund.id}; left pending for retry`,
      { refundId: refund.id, paymentTransactionId: payment.id, refundStatus: 'pending' },
      502,
      cause,
    );
  }

  return deps.db.transaction(async (tx) => {
    const txPayments = new PaymentTransactionsRepository(tx);
    const txRefunds = new RefundsRepository(tx);
    const txLedger = new LedgerEntriesRepository(tx);
    const locked = await txPayments.lockById(payment.id);
    // A concurrent finalizer of this same refund (sweeper vs listener) may
    // have completed it, and with it fully refunded the payment, while we
    // waited for the lock: that is a benign duplicate, not an error.
    const latest = await txRefunds.findById(refund.id);
    if (latest !== null && latest.status !== 'pending') {
      return { kind: 'not_pending', refund: latest };
    }
    if (locked === null || !REFUNDABLE.has(locked.status)) {
      throw new RepositoryError(
        `finalizeRefund: payment ${payment.id} is no longer refundable (status ${locked?.status ?? 'missing'})`,
      );
    }
    const completed = await txRefunds.transitionStatus(refund.id, 'pending', 'completed', {
      providerRef: upstreamId,
      completedAt: now,
    });
    if (completed === null) {
      const current = await txRefunds.findById(refund.id);
      if (current === null) {
        throw new RepositoryError(`finalizeRefund: refund ${refund.id} vanished mid-finalize`);
      }
      return { kind: 'not_pending', refund: current };
    }
    const order = await new OrdersRepository(tx).findById(refund.orderId);
    if (order === null) {
      throw new RepositoryError(`finalizeRefund: order ${refund.orderId} missing`);
    }
    const orderLedger = await txLedger.listForOrder(order.id);
    const prior = priorRefundedFromLedger(orderLedger, locked.amountCents);
    await txLedger.recordTransaction(
      buildRefundLedgerEntries({
        order,
        orderLedger,
        refundId: refund.id,
        amountCents: refund.amountCents,
        priorRefundedCents: prior,
        occurredAt: now,
        label: 'refund',
      }),
    );
    const next =
      prior + refund.amountCents >= locked.amountCents ? 'refunded' : 'partially_refunded';
    const advanced = await txPayments.updateStatus(locked.id, next);
    if (advanced === null) {
      throw new RepositoryError(
        `finalizeRefund: payment ${locked.id} could not advance ${locked.status} → ${next}`,
      );
    }
    return { kind: 'completed', refund: completed, order };
  });
}

export type FailedOrderReversalOutcome =
  | { readonly kind: 'order_not_failed' }
  | { readonly kind: 'not_reversible'; readonly status: PaymentTransaction['status'] }
  | { readonly kind: 'canceled' }
  /**
   * A checkout charge row still on its `pending:` placeholder ref, older than
   * the charge timeout, was failed with `CHECKOUT_OUTCOME_UNKNOWN_CODE`. The
   * checkout may have crashed after Aeropay created the payment, so this is
   * not proof that nothing was charged: if Aeropay holds a payment for the
   * order, its webhooks match this row by `order_ref` and void or refund it.
   * No provider call was made here.
   */
  | { readonly kind: 'pending_charge_outcome_unknown' }
  /**
   * The checkout charge may still be in flight (a `pending:` row younger than
   * the charge timeout); the checkout charge path owns it. Retried later.
   */
  | { readonly kind: 'charge_in_flight' }
  /** The provider refused the void (e.g. it already settled upstream); retried later. */
  | { readonly kind: 'cancel_failed'; readonly error: string }
  /** Another writer moved the row first (e.g. a settlement webhook). */
  | { readonly kind: 'cancel_raced'; readonly status: PaymentTransaction['status'] }
  | { readonly kind: 'nothing_to_refund' }
  | { readonly kind: 'refunded'; readonly refund: Refund; readonly order: Order }
  /**
   * The provider call had an indeterminate outcome; the refund stays pending
   * and is retried under the same idempotency key.
   */
  | { readonly kind: 'refund_pending'; readonly refundId: string; readonly error: string }
  /**
   * The provider definitively refused the automatic refund (now or on an
   * earlier attempt). No new refund is created; the payment is flagged
   * `automatic_refund_rejected` for ops.
   */
  | { readonly kind: 'refund_rejected'; readonly refundId: string | null };

/** Review reason raised when the provider refuses a failed order's refund. */
export const AUTOMATIC_REFUND_REJECTED_REVIEW_REASON = 'automatic_refund_rejected';

type AutomaticRefundClaim =
  | { readonly kind: 'none' }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'refund'; readonly refund: Refund };

/**
 * Give a failed order's money back (H-10). For a payment that has not
 * settled, void it with the provider and mark it `canceled`; for a settled
 * one, refund whatever pending + completed refunds do not already cover.
 *
 * Idempotent and at-most-once per order: under the payment row lock it
 * reuses the order's open automatic refund (same id, so the same
 * `refund:<id>` idempotency key) instead of creating another, and it never
 * creates a new automatic refund once the provider has definitively refused
 * one. The listener, a redelivered event and the sweeper can all call it for
 * the same order and the customer is refunded at most the remaining principal,
 * exactly once.
 */
export async function reverseFailedOrderPayment(
  deps: PaymentFlowDeps,
  input: {
    readonly paymentTransactionId: string;
    /** Who triggered the order failure; defaults to the customer for system actors. */
    readonly initiatedByUserId: string | null;
    readonly now?: Date;
  },
): Promise<FailedOrderReversalOutcome> {
  const now = input.now ?? new Date();
  const payments = new PaymentTransactionsRepository(deps.db);
  const payment = await payments.findById(input.paymentTransactionId);
  if (payment === null) {
    throw new RepositoryError(
      `reverseFailedOrderPayment: payment ${input.paymentTransactionId} not found`,
    );
  }
  const order = await new OrdersRepository(deps.db).findById(payment.orderId);
  if (order === null) {
    throw new RepositoryError(`reverseFailedOrderPayment: order ${payment.orderId} missing`);
  }
  if (!isFailedTerminalOrderStatus(order.status)) return { kind: 'order_not_failed' };

  if (
    payment.status === 'initiated' &&
    payment.providerRef.startsWith(CHECKOUT_PENDING_PROVIDER_REF_PREFIX)
  ) {
    // The placeholder is not an Aeropay id, so there is nothing to void by
    // ref. It does not prove the charge never happened: a checkout that
    // crashed after createPayment succeeded leaves exactly this row.
    if (now.getTime() - payment.initiatedAt.getTime() < CHECKOUT_CHARGE_TIMEOUT_MS) {
      return { kind: 'charge_in_flight' };
    }
    const failed = await payments.failStalePendingCheckoutCharge(payment.id, {
      failedAt: now,
      failureReason:
        `order is ${order.status}; checkout charge outcome unknown, ` +
        'a late Aeropay payment for it is reversed by order_ref',
    });
    if (failed === null) {
      const current = await payments.findById(payment.id);
      return { kind: 'cancel_raced', status: current?.status ?? payment.status };
    }
    return { kind: 'pending_charge_outcome_unknown' };
  }

  if (payment.status === 'initiated' || payment.status === 'authorized') {
    try {
      await deps.gateway.cancelPayment(payment.providerRef);
    } catch (err) {
      return { kind: 'cancel_failed', error: err instanceof Error ? err.message : String(err) };
    }
    const canceled = await payments.updateStatus(payment.id, 'canceled', { canceledAt: now });
    if (canceled === null) {
      const current = await payments.findById(payment.id);
      return { kind: 'cancel_raced', status: current?.status ?? payment.status };
    }
    return { kind: 'canceled' };
  }

  if (!REFUNDABLE.has(payment.status)) {
    return { kind: 'not_reversible', status: payment.status };
  }

  const claim = await deps.db.transaction(async (tx): Promise<AutomaticRefundClaim> => {
    const locked = await new PaymentTransactionsRepository(tx).lockById(payment.id);
    if (locked === null || !REFUNDABLE.has(locked.status)) return { kind: 'none' };
    const txRefunds = new RefundsRepository(tx);
    const open = await txRefunds.findOpenAutomatic(order.id);
    if (open !== null) return { kind: 'refund', refund: open };
    if (await txRefunds.hasRejectedAutomatic(order.id)) return { kind: 'rejected' };
    const committed = await txRefunds.committedCents(order.id);
    const remaining = locked.amountCents - committed;
    if (remaining <= 0) return { kind: 'none' };
    const refund = await txRefunds.create({
      orderId: order.id,
      amountCents: remaining,
      reasonCode: `order_${order.status}`,
      reasonNotes: `Automatic refund: the order ended ${order.status.replace(/_/g, ' ')}.`,
      initiatedBy: input.initiatedByUserId ?? order.userId,
      approvedBy: null,
      providerRef: null,
      status: 'pending',
      automatic: true,
      createdAt: now,
    });
    return { kind: 'refund', refund };
  });
  if (claim.kind === 'none') return { kind: 'nothing_to_refund' };
  if (claim.kind === 'rejected') return { kind: 'refund_rejected', refundId: null };

  let finalized: FinalizeRefundOutcome;
  try {
    finalized = await finalizeRefund(deps, claim.refund.id, now);
  } catch (err) {
    if (!(err instanceof PaymentError)) throw err;
    if (err.details['refundStatus'] === 'failed') {
      await payments.flagForReview(payment.id, AUTOMATIC_REFUND_REJECTED_REVIEW_REASON, now);
      return { kind: 'refund_rejected', refundId: claim.refund.id };
    }
    return { kind: 'refund_pending', refundId: claim.refund.id, error: err.message };
  }
  if (finalized.kind !== 'completed') return { kind: 'nothing_to_refund' };
  return { kind: 'refunded', refund: finalized.refund, order: finalized.order };
}

export type RefundRetryOutcome =
  | { readonly kind: 'completed'; readonly refund: Refund; readonly order: Order }
  | { readonly kind: 'not_pending' }
  /** The provider outcome is still unknown; the refund stays pending for the next tick. */
  | { readonly kind: 'still_pending'; readonly error: string }
  /** The provider definitively refused it; the refund is now `failed`. */
  | { readonly kind: 'rejected'; readonly automatic: boolean };

/**
 * The workers' retry of one pending refund (H-10): finalize the SAME refund
 * id, so the provider sees the same `refund:<id>` idempotency key and a
 * refund whose first attempt timed out after executing upstream is coalesced,
 * never repeated. A definitive refusal of an automatic refund flags the
 * payment `automatic_refund_rejected` for ops, exactly as the reversal does.
 */
export async function retryPendingRefund(
  deps: PaymentFlowDeps,
  refundId: string,
  now: Date = new Date(),
): Promise<RefundRetryOutcome> {
  let finalized: FinalizeRefundOutcome;
  try {
    finalized = await finalizeRefund(deps, refundId, now);
  } catch (err) {
    if (!(err instanceof PaymentError)) throw err;
    if (err.details['refundStatus'] !== 'failed') {
      return { kind: 'still_pending', error: err.message };
    }
    const refund = await new RefundsRepository(deps.db).findById(refundId);
    const automatic = refund?.automatic ?? false;
    if (refund !== null && automatic) {
      const payment = findSettledOrRefundedPayment(
        await new PaymentTransactionsRepository(deps.db).listForOrder(refund.orderId),
      );
      if (payment !== null) {
        await new PaymentTransactionsRepository(deps.db).flagForReview(
          payment.id,
          AUTOMATIC_REFUND_REJECTED_REVIEW_REASON,
          now,
        );
      }
    }
    return { kind: 'rejected', automatic };
  }
  if (finalized.kind !== 'completed') return { kind: 'not_pending' };
  return finalized;
}

function findSettledOrRefundedPayment(
  rows: readonly PaymentTransaction[],
): PaymentTransaction | null {
  return (
    rows.find(
      (t) => t.status === 'settled' || t.status === 'partially_refunded' || t.status === 'refunded',
    ) ?? null
  );
}

/** Order states in which the order's driver is the one who earned its driver legs. */
const DRIVER_EARNED_STATUSES: ReadonlySet<Order['status']> = new Set(['delivered', 'disputed']);

/**
 * Move an order's driver earnings onto the driver who delivered it (Payments
 * M9). Settlement credits the driver assigned at that moment, or the held
 * driver account (null ref) when none was. If the order later changed hands
 * (driver A was assigned at settlement, sent DRIVER_CANCELED, driver B
 * delivered), A holds earnings B made. On delivery, every positive driver net
 * for the order on a ref other than `orders.driver_id` is debited there and
 * credited to the delivering driver. If A already cashed the tip out, A's
 * unpaid balance goes negative and is drawn down by A's next earnings, the same
 * carry-forward rule refunds use.
 *
 * Returns the amount moved (0 when nothing was misassigned, or the order is
 * not delivered / disputed). Idempotent under the payment row lock.
 */
export async function assignHeldDriverEarnings(
  db: Database,
  orderId: string,
  now: Date = new Date(),
): Promise<number> {
  // Cheap unlocked pre-check: almost every delivered order has nothing to
  // move, and the delivered listener should not open a locking transaction.
  const current = await new OrdersRepository(db).findById(orderId);
  if (current?.driverId == null || !DRIVER_EARNED_STATUSES.has(current.status)) return 0;
  const ledgerRead = new LedgerEntriesRepository(db);
  if ((await ledgerRead.misassignedDriverCentsForOrder(orderId, current.driverId)) <= 0) return 0;
  return db.transaction(async (tx) => {
    await new PaymentTransactionsRepository(tx).lockForOrder(orderId);
    const order = await new OrdersRepository(tx).findById(orderId);
    const driverId = order?.driverId ?? null;
    if (order === null || driverId === null || !DRIVER_EARNED_STATUSES.has(order.status)) return 0;
    const ledger = new LedgerEntriesRepository(tx);
    const misplaced = (await ledger.driverEarningsByRefForOrder(orderId)).filter(
      (r) => r.accountRef !== driverId,
    );
    const total = misplaced.reduce((sum, r) => sum + r.netCents, 0);
    if (total <= 0) return 0;
    await ledger.recordTransaction([
      ...misplaced.map((r) => ({
        orderId,
        accountType: 'driver' as const,
        accountRef: r.accountRef,
        debitCents: r.netCents,
        creditCents: 0,
        description:
          r.accountRef === null
            ? `Order ${order.shortCode} held driver earnings released`
            : `Order ${order.shortCode} driver earnings moved to the delivering driver`,
        occurredAt: now,
      })),
      {
        orderId,
        accountType: 'driver',
        accountRef: driverId,
        debitCents: 0,
        creditCents: total,
        description: `Order ${order.shortCode} driver payout (delivering driver)`,
        occurredAt: now,
      },
    ]);
    return total;
  });
}

const CENTRAL_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** `YYYY-MM-DD` of an instant in America/Chicago (the business calendar). */
export function centralDate(instant: Date): string {
  return CENTRAL_DATE.format(instant);
}

export type PayoutClaim =
  | { readonly kind: 'created'; readonly payout: Payout; readonly entryCount: number }
  /** Nothing to pay: no unpaid entries, or they net to <= 0 (carried forward). */
  | { readonly kind: 'nothing'; readonly netCents: number };

/**
 * Turn a recipient's unpaid ledger entries into a `pending` payout (H-14,
 * M-3, M-26). Under the recipient lock (shared with driver cashout):
 *
 *   1. read every unpaid entry for the recipient (no date window — a
 *      settlement that landed after an earlier run, or a missed run, is
 *      simply still unpaid);
 *   2. net them (credits − debits). If the net is <= 0 — a refund-only day, or
 *      refunds exceeding sales — nothing is created and the entries stay
 *      unpaid, so the negative balance carries forward and draws down the
 *      next positive one;
 *   3. otherwise insert the payout and allocate exactly the entries it pays.
 *
 * `gross_cents` is the credits paid, `fees_cents` the debits netted against
 * them (refund drawdowns, cashouts, tip clawbacks), `net_cents` the transfer.
 * `period_start` is the Central date of the oldest entry paid, `period_end`
 * the run date. Runs in its own transaction.
 */
export async function claimUnpaidEntriesForPayout(
  db: Database,
  input: {
    readonly recipientType: PayoutRecipient;
    readonly recipientId: string;
    readonly now: Date;
  },
): Promise<PayoutClaim> {
  return db.transaction(async (tx) => {
    const payouts = new PayoutsRepository(tx);
    await payouts.lockRecipient(input.recipientType, input.recipientId);
    const entries = await new LedgerEntriesRepository(tx).listUnpaidForRecipient(
      input.recipientType,
      input.recipientId,
    );
    const credits = entries.reduce((sum, e) => sum + e.creditCents, 0);
    const debits = entries.reduce((sum, e) => sum + e.debitCents, 0);
    const net = credits - debits;
    const oldest = entries[0];
    if (oldest === undefined || net <= 0) return { kind: 'nothing', netCents: net };
    const runDate = centralDate(input.now);
    const payout = await payouts.create({
      recipientType: input.recipientType,
      recipientId: input.recipientId,
      periodStart: centralDate(oldest.occurredAt),
      periodEnd: runDate,
      grossCents: credits,
      feesCents: debits,
      netCents: net,
      status: 'pending',
      scheduledFor: runDate,
    });
    await payouts.allocateEntries(
      payout.id,
      entries.map((e) => e.id),
    );
    return { kind: 'created', payout, entryCount: entries.length };
  });
}
