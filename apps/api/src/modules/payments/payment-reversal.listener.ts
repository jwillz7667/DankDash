/**
 * Money reactions to order state changes.
 *
 * 1. Failed terminal states (H-10). When an order ends `canceled`,
 *    `rejected`, `payment_failed`, `dispatch_failed` or `returned_to_store`
 *    the customer never received the goods, so the charge must be given back:
 *    an unsettled payment is voided with Aeropay and marked `canceled`; a
 *    settled one is refunded for whatever pending + completed refunds do not
 *    already cover. Both go through `reverseFailedOrderPayment` in
 *    @dankdash/db, which the workers' reversal sweeper also calls for any
 *    order this listener missed (process restart, provider outage, a payment
 *    that settled after the order failed).
 *
 * 2. Delivered (Payments M9). An order that settled before a driver was
 *    assigned parked the driver's tip and delivery fee on the held driver
 *    account; on delivery it moves to the delivering driver.
 *
 * Idempotency: listeners must tolerate redelivery per
 * (orderId, toStatus, eventId). Both operations are idempotent under the
 * payment row lock — a canceled payment is not reversible again, the refund
 * amount is computed from committed refunds, and a zero held balance moves
 * nothing — so a duplicate event is a no-op.
 *
 * Failures are logged, never thrown: the order transition is already durable
 * and the sweeper retries.
 */
import {
  assignHeldDriverEarnings,
  isFailedTerminalOrderStatus,
  reverseFailedOrderPayment,
  type Database,
  type PaymentTransactionsRepository,
} from '@dankdash/db';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { DRIZZLE_DB } from '../../infrastructure/drizzle.module.js';
import {
  ORDER_TRANSITIONED_EVENT,
  OrderTransitionedEvent,
} from '../orders/order-transition.events.js';
import { REFUND_ISSUED_EVENT, RefundIssuedEvent } from './refund-issued.events.js';
import { AEROPAY_CLIENT, type AeropayClientLike } from './tokens.js';

@Injectable()
export class PaymentReversalListener {
  private readonly logger = new Logger(PaymentReversalListener.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: Database,
    private readonly payments: Pick<PaymentTransactionsRepository, 'listForOrder'>,
    @Inject(AEROPAY_CLIENT) private readonly aeropay: AeropayClientLike,
    private readonly events: EventEmitter2,
  ) {}

  @OnEvent(ORDER_TRANSITIONED_EVENT, { suppressErrors: true })
  async onOrderTransitioned(event: OrderTransitionedEvent): Promise<void> {
    try {
      if (isFailedTerminalOrderStatus(event.toStatus)) {
        await this.reverse(event);
      } else if (event.toStatus === 'delivered') {
        const moved = await assignHeldDriverEarnings(this.db, event.orderId, event.occurredAt);
        if (moved > 0) {
          this.logger.log(
            `assigned ${String(moved)}¢ of held driver earnings on delivered order ${event.orderId}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(
        `payment reaction to order ${event.orderId} → ${event.toStatus} failed; the payout ` +
          `sweeper will retry: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
    }
  }

  private async reverse(event: OrderTransitionedEvent): Promise<void> {
    const rows = await this.payments.listForOrder(event.orderId);
    for (const payment of rows) {
      if (payment.provider !== 'aeropay') continue;
      const outcome = await reverseFailedOrderPayment(
        { db: this.db, gateway: this.aeropay },
        {
          paymentTransactionId: payment.id,
          initiatedByUserId: event.actor.userId ?? null,
          now: event.occurredAt,
        },
      );
      switch (outcome.kind) {
        case 'canceled':
          this.logger.log(
            `voided payment ${payment.id} for order ${event.orderId} → ${event.toStatus}`,
          );
          break;
        case 'refunded':
          this.logger.log(
            `refunded ${String(outcome.refund.amountCents)}¢ (refund ${outcome.refund.id}) for ` +
              `order ${event.orderId} → ${event.toStatus}`,
          );
          this.events.emit(
            REFUND_ISSUED_EVENT,
            new RefundIssuedEvent({
              refundId: outcome.refund.id,
              orderId: outcome.order.id,
              userId: outcome.order.userId,
              amountCents: outcome.refund.amountCents,
              reason: outcome.refund.reasonNotes ?? 'Your order was not completed.',
            }),
          );
          break;
        case 'pending_charge_outcome_unknown':
          this.logger.warn(
            `checkout charge ${payment.id} for order ${event.orderId} never recorded an Aeropay ` +
              `id; failed as outcome unknown, a late Aeropay payment for it is reversed by order_ref`,
          );
          break;
        case 'charge_in_flight':
          this.logger.log(
            `checkout charge ${payment.id} for order ${event.orderId} may still be in flight; ` +
              `the checkout charge path owns it and the reversal sweeper rechecks it after the timeout`,
          );
          break;
        case 'cancel_failed':
          this.logger.warn(
            `could not void payment ${payment.id} for order ${event.orderId}: ${outcome.error}; ` +
              `the reversal sweeper will retry`,
          );
          break;
        case 'cancel_raced':
          this.logger.warn(
            `payment ${payment.id} moved to ${outcome.status} while voiding order ` +
              `${event.orderId}; the reversal sweeper will refund it once settled`,
          );
          break;
        case 'refund_pending':
          this.logger.warn(
            `refund ${outcome.refundId} for order ${event.orderId} has an unknown provider ` +
              `outcome (${outcome.error}); left pending, the reversal sweeper retries it under ` +
              `the same idempotency key`,
          );
          break;
        case 'refund_rejected':
          this.logger.error(
            `ALERT payment.automatic_refund_rejected: Aeropay refused the automatic refund ` +
              `${outcome.refundId ?? '(earlier attempt)'} for order ${event.orderId} → ` +
              `${event.toStatus}; payment_tx=${payment.id} flagged for review`,
          );
          break;
        case 'order_not_failed':
        case 'not_reversible':
        case 'nothing_to_refund':
          break;
      }
    }
  }
}
