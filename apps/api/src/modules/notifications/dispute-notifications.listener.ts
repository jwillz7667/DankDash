/**
 * Bridges the order-dispute domain events onto notification dispatches:
 *
 *   dispute.opened   → every active staff member of the dispensary gets the
 *     vendor `dispute.opened` notification (email + in_app), so a customer's
 *     report doesn't sit unseen. Fan-out is bounded by the dispensary's staff
 *     roster and dispatched sequentially — no unbounded `Promise.all`.
 *   dispute.resolved → the order's customer gets the consumer `dispute.resolved`
 *     notification (push + in_app).
 *
 * Both `@OnEvent` handlers swallow-and-log: the dispute mutation is already
 * durable when the event fires, so a notifier failure must never bubble back.
 */
import {
  type DispensariesRepository,
  type DispensaryStaffRepository,
  type DisputeCategory,
  type OrdersRepository,
} from '@dankdash/db';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  DISPUTE_OPENED_EVENT,
  DISPUTE_RESOLVED_EVENT,
  DisputeOpenedEvent,
  DisputeResolvedEvent,
} from '../disputes/dispute.events.js';
import { NotificationDispatcher } from './notification-dispatcher.service.js';

const CATEGORY_LABEL: Readonly<Record<DisputeCategory, string>> = {
  missing_item: 'Missing item',
  wrong_item: 'Wrong item',
  quality: 'Quality issue',
  late: 'Late delivery',
  other: 'Other',
};

export interface DisputeNotificationsListenerDeps {
  readonly dispatcher: NotificationDispatcher;
  readonly dispensaries: DispensariesRepository;
  readonly staff: DispensaryStaffRepository;
  /** Resolves `orders.short_code` for the customer-facing order reference. */
  readonly orders: OrdersRepository;
}

@Injectable()
export class DisputeNotificationsListener {
  private readonly logger = new Logger(DisputeNotificationsListener.name);

  constructor(private readonly deps: DisputeNotificationsListenerDeps) {}

  @OnEvent(DISPUTE_OPENED_EVENT, { suppressErrors: true })
  async onDisputeOpened(event: DisputeOpenedEvent): Promise<void> {
    try {
      const dispensary = await this.deps.dispensaries.findById(event.dispensaryId);
      if (dispensary === null) {
        this.logger.warn(
          `dispute-opened notification: dispensary ${event.dispensaryId} not found for order ${event.orderId}`,
        );
        return;
      }
      const dispensaryName = dispensary.dba ?? dispensary.legalName;
      const staff = await this.deps.staff.listActiveForDispensary(event.dispensaryId);
      const recipients = staff.filter((member) => member.acceptedAt !== null);
      if (recipients.length === 0) {
        this.logger.warn(
          `dispute-opened notification: no active staff for dispensary ${event.dispensaryId} (order ${event.orderId})`,
        );
        return;
      }
      for (const member of recipients) {
        await this.deps.dispatcher.dispatch({
          userId: member.userId,
          templateKey: 'dispute.opened',
          payload: {
            orderId: event.orderId,
            shortCode: event.shortCode,
            dispensaryName,
            categoryLabel: CATEGORY_LABEL[event.category],
          },
          // Portal is web-only; dispute.opened renders email + in_app, so
          // appVariant is inert here (mirrors vendor.new_order).
          appVariant: 'consumer',
          idempotencyKey: event.disputeId,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `dispute-opened notification failed for order ${event.orderId}: ${message}`,
        err instanceof Error ? err.stack : undefined,
      );
    }
  }

  @OnEvent(DISPUTE_RESOLVED_EVENT, { suppressErrors: true })
  async onDisputeResolved(event: DisputeResolvedEvent): Promise<void> {
    try {
      const order = await this.deps.orders.findById(event.orderId);
      if (order === null) {
        this.logger.warn(`dispute-resolved notification: order ${event.orderId} not found`);
        return;
      }
      await this.deps.dispatcher.dispatch({
        userId: event.userId,
        templateKey: 'dispute.resolved',
        payload: {
          orderId: event.orderId,
          shortCode: order.shortCode,
          resolution: event.resolution,
          ...(event.refundAmountCents !== null
            ? { refundAmountCents: event.refundAmountCents }
            : {}),
        },
        appVariant: 'consumer',
        idempotencyKey: event.disputeId,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `dispute-resolved notification failed for order ${event.orderId}: ${message}`,
        err instanceof Error ? err.stack : undefined,
      );
    }
  }
}
