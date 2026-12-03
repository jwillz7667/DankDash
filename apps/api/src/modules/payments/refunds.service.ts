/**
 * Refunds service — owns the two-step refund lifecycle:
 *
 *   1. **Vendor initiates** (`initiate`) — a manager or owner of the order's
 *      dispensary POSTs `/v1/vendor/orders/:id/refund`. Budtenders cannot
 *      move money (M-7). We create a `refunds` row and either finalize it
 *      immediately or leave it `pending` for an admin.
 *
 *   2. **Admin approves** (`approve`) — for refunds above the auto-approve
 *      limit, an admin POSTs `/v1/admin/refunds/:id/approve`. The approval is
 *      a compare-and-set (`WHERE status = 'pending' AND approved_by IS NULL`),
 *      so two admins racing produce one approval and one finalize.
 *
 * Budget and auto-approve (M-7). Refund creation runs in a transaction that
 * first locks the order's payment row (`SELECT … FOR UPDATE`) and then reads
 * the order's *committed* refunds — completed AND pending. Two parallel
 * requests therefore serialise, and the second sees the first's pending row:
 *
 *   - committed + amount must not exceed the charge;
 *   - the auto-approve limit applies to committed + amount (the cumulative
 *     refunded total), so six $50 refunds on a $300 order need an admin from
 *     the second one on, exactly like one $300 refund.
 *
 * Finalization (Aeropay call, refund row → completed, payment row advance,
 * reversal ledger legs) is `finalizeRefund` in @dankdash/db — one
 * implementation shared with the failed-order auto-reversal and the workers
 * sweeper. The provider call is made outside any transaction with idempotency
 * key `refund:<id>`; the ledger write is guarded by a compare-and-set on the
 * refund row under the payment row lock, so a duplicate finalize never
 * double-reverses. The ledger legs reverse taxes, platform fee and tip in
 * proportion instead of charging the dispensary for all of it (M-8).
 *
 * Provider errors (H-10): a definitive Aeropay rejection fails the refund
 * (402). A timeout or 5xx leaves it `pending` and surfaces a 502; the attempt
 * is stamped on the row, so the workers' refund retry sweep finalizes it under
 * the same `refund:<id>` key instead of anyone re-requesting it under a new
 * one. Its budget stays reserved meanwhile.
 */
import {
  finalizeRefund,
  findRefundablePayment,
  type Database,
  type FinalizeRefundOutcome,
  type LedgerEntriesRepository,
  type Order,
  type OrdersRepository,
  type PaymentTransactionsRepository,
  type Refund,
  type RefundsRepository,
} from '@dankdash/db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@dankdash/types';
import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { REFUND_AUTO_APPROVE_LIMIT_CENTS } from './dto/refund.dto.js';
import { REFUND_ISSUED_EVENT, RefundIssuedEvent } from './refund-issued.events.js';
import { AEROPAY_CLIENT, type AeropayClientLike } from './tokens.js';
import type { InitiateRefundRequest, RefundResponse } from './dto/index.js';
import type { VendorContext } from '../listings/vendor/vendor-context.types.js';

/**
 * Repositories refund creation re-binds to the transactional handle so the
 * payment lock, the committed-budget read and the insert share one
 * transaction.
 */
export interface RefundScopedRepos {
  readonly refunds: RefundsRepository;
  readonly paymentTransactions: PaymentTransactionsRepository;
  readonly ledgerEntries: LedgerEntriesRepository;
}

export type RefundScopedReposFactory = (db: Database) => RefundScopedRepos;

/** Finalizes a pending refund; production uses `finalizeRefund` from @dankdash/db. */
export type RefundFinalizer = (refundId: string) => Promise<FinalizeRefundOutcome>;

/** Per-dispensary staff roles allowed to initiate a refund (M-7). */
const REFUND_STAFF_ROLES: ReadonlySet<string> = new Set(['manager', 'owner']);

export interface PendingRefund {
  readonly refund: Refund;
  readonly requiresAdminApproval: boolean;
}

@Injectable()
export class RefundsService {
  private readonly finalizer: RefundFinalizer;

  constructor(
    private readonly orders: OrdersRepository,
    private readonly refunds: RefundsRepository,
    private readonly db: Database,
    private readonly refundReposFor: RefundScopedReposFactory,
    @Inject(AEROPAY_CLIENT) aeropay: AeropayClientLike,
    private readonly events: EventEmitter2,
    finalizer?: RefundFinalizer,
  ) {
    this.finalizer =
      finalizer ?? ((refundId: string) => finalizeRefund({ db, gateway: aeropay }, refundId));
  }

  /**
   * Vendor entry point. Creates the refund row and finalizes it when the
   * cumulative refunded total stays within the auto-approve limit; otherwise
   * leaves it `pending` for an admin.
   *
   * Cross-dispensary protection: a mismatched dispensary surfaces as the same
   * 404 a missing order does.
   */
  async initiate(
    ctx: VendorContext,
    orderId: string,
    body: InitiateRefundRequest,
  ): Promise<RefundResponse> {
    const order = await this.orders.findById(orderId);
    if (order?.dispensaryId !== ctx.dispensaryId) {
      throw new NotFoundError('order', orderId);
    }
    const pending = await this.db.transaction((tx) =>
      this.createPendingRefundInTx(tx, ctx, order, body),
    );
    if (pending.requiresAdminApproval) {
      return projectRefund(pending.refund, true);
    }
    const completed = await this.finalizeAndNotify(pending.refund.id);
    return projectRefund(completed, false);
  }

  /**
   * Validate and insert a `pending` refund inside the caller's transaction.
   * Used by `initiate` and by dispute resolution, which must create the refund
   * in the same transaction that resolves the dispute so a lost resolve race
   * leaves no orphan refund behind.
   *
   * Locks the order's payment row first; see the file header for the budget
   * and auto-approve rules.
   */
  async createPendingRefundInTx(
    tx: Database,
    ctx: VendorContext,
    order: Order,
    body: InitiateRefundRequest,
  ): Promise<PendingRefund> {
    assertCanRefund(ctx);
    if (order.dispensaryId !== ctx.dispensaryId) {
      throw new NotFoundError('order', order.id);
    }
    const scoped = this.refundReposFor(tx);
    const payment = findRefundablePayment(await scoped.paymentTransactions.lockForOrder(order.id));
    if (payment === null) {
      throw new ConflictError(
        'NO_REFUNDABLE_PAYMENT',
        'order has no settled payment that can be refunded',
        { orderId: order.id },
      );
    }
    const committed = await scoped.refunds.committedCents(order.id);
    if (committed + body.amountCents > payment.amountCents) {
      throw new ValidationError('refund amount would exceed the original charge', {
        orderId: order.id,
        requestedCents: body.amountCents,
        alreadyCommittedCents: committed,
        chargeCents: payment.amountCents,
      });
    }
    const requiresAdminApproval = committed + body.amountCents > REFUND_AUTO_APPROVE_LIMIT_CENTS;
    const refund = await scoped.refunds.create({
      orderId: order.id,
      amountCents: body.amountCents,
      reasonCode: body.reasonCode,
      reasonNotes: body.reasonNotes ?? null,
      initiatedBy: ctx.userId,
      approvedBy: null,
      providerRef: null,
      status: 'pending',
    });
    return { refund, requiresAdminApproval };
  }

  /**
   * Admin entry point. Refuses when the refund does not exist (404), is not
   * `pending` or was already approved (409), or the approver initiated it
   * (422, separation of duties).
   */
  async approve(adminUserId: string, refundId: string): Promise<RefundResponse> {
    const refund = await this.refunds.findById(refundId);
    if (refund === null) {
      throw new NotFoundError('refund', refundId);
    }
    if (refund.status !== 'pending') {
      throw notPending(refund);
    }
    if (refund.initiatedBy === adminUserId) {
      throw new ValidationError(
        'approver cannot be the same user that initiated the refund (separation of duties)',
        { refundId, userId: adminUserId },
      );
    }
    const approved = await this.refunds.approveIfPending(refund.id, adminUserId);
    if (approved === null) {
      const current = await this.refunds.findById(refundId);
      if (current === null) throw new NotFoundError('refund', refundId);
      throw notPending(current);
    }
    const completed = await this.finalizeAndNotify(approved.id);
    return projectRefund(completed, true);
  }

  /**
   * Finalize a pending refund and, once the money movement is durable, emit
   * the customer notification. A refund another caller already finalized
   * surfaces as 409 REFUND_NOT_PENDING.
   */
  async finalizeAndNotify(refundId: string): Promise<Refund> {
    const outcome = await this.finalizer(refundId);
    if (outcome.kind !== 'completed') {
      throw notPending(outcome.refund);
    }
    // Post-commit: a notifier failure cannot roll back the money movement.
    this.events.emit(
      REFUND_ISSUED_EVENT,
      new RefundIssuedEvent({
        refundId: outcome.refund.id,
        orderId: outcome.order.id,
        userId: outcome.order.userId,
        amountCents: outcome.refund.amountCents,
        reason: outcome.refund.reasonNotes ?? 'We issued a refund for your order.',
      }),
    );
    return outcome.refund;
  }
}

function assertCanRefund(ctx: VendorContext): void {
  if (!REFUND_STAFF_ROLES.has(ctx.staffRole)) {
    throw new ForbiddenError('Refunds require a manager or owner role at this dispensary', {
      dispensaryId: ctx.dispensaryId,
      staffRole: ctx.staffRole,
    });
  }
}

function notPending(refund: Refund): ConflictError {
  return new ConflictError(
    'REFUND_NOT_PENDING',
    `refund ${refund.id} is ${refund.status}${refund.approvedBy === null ? '' : ' (already approved)'} and cannot be approved or finalized`,
    { refundId: refund.id, status: refund.status },
  );
}

export function projectRefund(row: Refund, requiresAdminApproval: boolean): RefundResponse {
  return {
    id: row.id,
    orderId: row.orderId,
    amountCents: row.amountCents,
    reasonCode: row.reasonCode,
    reasonNotes: row.reasonNotes,
    initiatedBy: row.initiatedBy,
    approvedBy: row.approvedBy,
    providerRef: row.providerRef,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt === null ? null : row.completedAt.toISOString(),
    requiresAdminApproval,
  };
}
