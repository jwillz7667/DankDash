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
import { buildRefundLedgerEntries, priorRefundedFromLedger } from '../domain/refund-ledger.js';
import { OrdersRepository } from '../repositories/orders.repo.js';
import {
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
 * Move a `pending` refund to `completed`: call the provider (outside any
 * transaction, idempotency key `refund:<id>` so a retry coalesces upstream),
 * then, under the payment row lock, compare-and-set the refund to `completed`,
 * write the proportional reversal legs (M-8) and advance the payment row.
 *
 * Provider failure marks the refund `failed` (compare-and-set, so a refund a
 * concurrent finalizer already completed is left alone) and throws a 502
 * PaymentError. A refund that is no longer `pending` is reported as
 * `not_pending` without touching the provider, which is what makes a second
 * concurrent approve, or a sweeper retry, harmless.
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
    await refunds.transitionStatus(refund.id, 'pending', 'failed');
    throw new PaymentError(
      'PAYMENT_PROVIDER_UNAVAILABLE',
      `provider refund failed for refund ${refund.id}`,
      { refundId: refund.id, paymentTransactionId: payment.id },
      502,
      cause,
    );
  }

  return deps.db.transaction(async (tx) => {
    const txPayments = new PaymentTransactionsRepository(tx);
    const txRefunds = new RefundsRepository(tx);
    const txLedger = new LedgerEntriesRepository(tx);
    const locked = await txPayments.lockById(payment.id);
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
  /** The provider refused the void (e.g. it already settled upstream); retried later. */
  | { readonly kind: 'cancel_failed'; readonly error: string }
  /** Another writer moved the row first (e.g. a settlement webhook). */
  | { readonly kind: 'cancel_raced'; readonly status: PaymentTransaction['status'] }
  | { readonly kind: 'nothing_to_refund' }
  | { readonly kind: 'refunded'; readonly refund: Refund; readonly order: Order };

/**
 * Give a failed order's money back (H-10). For a payment that has not
 * settled, void it with the provider and mark it `canceled`; for a settled
 * one, refund whatever pending + completed refunds do not already cover.
 *
 * Idempotent: a canceled payment is not reversible again, and the refund
 * amount is computed under the payment row lock from committed refunds, so
 * the listener, a redelivered event and the sweeper can all call it for the
 * same order and at most the remaining principal is refunded.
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

  const refund = await deps.db.transaction(async (tx) => {
    const locked = await new PaymentTransactionsRepository(tx).lockById(payment.id);
    if (locked === null || !REFUNDABLE.has(locked.status)) return null;
    const txRefunds = new RefundsRepository(tx);
    const committed = await txRefunds.committedCents(order.id);
    const remaining = locked.amountCents - committed;
    if (remaining <= 0) return null;
    return txRefunds.create({
      orderId: order.id,
      amountCents: remaining,
      reasonCode: `order_${order.status}`,
      reasonNotes: `Automatic refund: the order ended ${order.status.replace(/_/g, ' ')}.`,
      initiatedBy: input.initiatedByUserId ?? order.userId,
      approvedBy: null,
      providerRef: null,
      status: 'pending',
      createdAt: now,
    });
  });
  if (refund === null) return { kind: 'nothing_to_refund' };

  const finalized = await finalizeRefund(deps, refund.id, now);
  if (finalized.kind !== 'completed') return { kind: 'nothing_to_refund' };
  return { kind: 'refunded', refund: finalized.refund, order: finalized.order };
}

/**
 * Move driver earnings parked on the held driver account (an order that
 * settled before a driver was assigned — Payments M9) onto the driver who
 * delivered it. Returns the amount moved (0 when nothing was held, or the
 * order has no driver yet). Idempotent under the payment row lock: once the
 * held balance is zero there is nothing left to move.
 */
export async function assignHeldDriverEarnings(
  db: Database,
  orderId: string,
  now: Date = new Date(),
): Promise<number> {
  // Cheap unlocked pre-check: almost every delivered order has nothing held,
  // and the delivered listener should not open a locking transaction for it.
  if ((await new LedgerEntriesRepository(db).heldDriverCentsForOrder(orderId)) <= 0) return 0;
  return db.transaction(async (tx) => {
    await new PaymentTransactionsRepository(tx).lockForOrder(orderId);
    const order = await new OrdersRepository(tx).findById(orderId);
    if (order?.driverId == null) return 0;
    const ledger = new LedgerEntriesRepository(tx);
    const held = await ledger.heldDriverCentsForOrder(orderId);
    if (held <= 0) return 0;
    await ledger.recordTransaction([
      {
        orderId,
        accountType: 'driver',
        accountRef: null,
        debitCents: held,
        creditCents: 0,
        description: `Order ${order.shortCode} held driver earnings released`,
        occurredAt: now,
      },
      {
        orderId,
        accountType: 'driver',
        accountRef: order.driverId,
        debitCents: 0,
        creditCents: held,
        description: `Order ${order.shortCode} driver payout (assigned after settlement)`,
        occurredAt: now,
      },
    ]);
    return held;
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
