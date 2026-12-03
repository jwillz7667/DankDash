/**
 * Releases a promo redemption when its order ends without the customer
 * receiving anything (L-7).
 *
 * Checkout writes the `promo_redemptions` row inside the order transaction,
 * and the global / per-user caps are counted from that table. An order that
 * is then canceled, rejected, fails payment or never finds a driver kept its
 * redemption, so a one-per-customer code was burned by an order that never
 * happened. This listener deletes the row once the order reaches one of those
 * states.
 *
 * `returned_to_store` is deliberately excluded: that order left the store and
 * was refused at the door (typically a failed ID check), and giving the code
 * back would let the same customer retry the promo indefinitely.
 *
 * Idempotent: the delete is keyed on the unique `order_id`, so a redelivered
 * event finds nothing. Failures are logged; the transition is already durable,
 * and a lost release only means the customer keeps one consumed redemption.
 */
import { type PromoRedemptionsRepository } from '@dankdash/db';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  ORDER_TRANSITIONED_EVENT,
  OrderTransitionedEvent,
} from '../orders/order-transition.events.js';
import type { OrderState } from '@dankdash/orders';

export const PROMO_RELEASE_STATES: ReadonlySet<OrderState> = new Set<OrderState>([
  'canceled',
  'rejected',
  'payment_failed',
  'dispatch_failed',
]);

@Injectable()
export class PromoRedemptionReleaseListener {
  private readonly logger = new Logger(PromoRedemptionReleaseListener.name);

  constructor(private readonly redemptions: Pick<PromoRedemptionsRepository, 'releaseForOrder'>) {}

  @OnEvent(ORDER_TRANSITIONED_EVENT, { suppressErrors: true })
  async onOrderTransitioned(event: OrderTransitionedEvent): Promise<void> {
    if (!PROMO_RELEASE_STATES.has(event.toStatus)) return;
    try {
      const released = await this.redemptions.releaseForOrder(event.orderId);
      if (released !== null) {
        this.logger.log(
          `released promo redemption ${released.id} (promo ${released.promoId}) for order ` +
            `${event.orderId} → ${event.toStatus}`,
        );
      }
    } catch (err) {
      this.logger.error(
        `failed to release promo redemption for order ${event.orderId} → ${event.toStatus}: ` +
          (err instanceof Error ? err.message : String(err)),
        err instanceof Error ? err.stack : undefined,
      );
    }
  }
}
