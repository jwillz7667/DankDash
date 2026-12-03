import { describe, expect, it, vi } from 'vitest';
import { OrderTransitionedEvent } from '../orders/order-transition.events.js';
import { PromoRedemptionReleaseListener } from './promo-redemption-release.listener.js';
import type { PromoRedemption } from '@dankdash/db';
import type { OrderState } from '@dankdash/orders';

const ORDER_ID = '01900000-0000-7000-8000-000000000001';

function event(toStatus: OrderState): OrderTransitionedEvent {
  return new OrderTransitionedEvent({
    orderId: ORDER_ID,
    eventId: '01935f3d-0000-7000-8000-00000000e001',
    fromStatus: 'placed',
    toStatus,
    event: 'CUSTOMER_CANCEL',
    actor: { role: 'system' },
    occurredAt: new Date('2026-12-02T18:00:00Z'),
  });
}

function redemption(): PromoRedemption {
  return {
    id: 'red-1',
    promoId: 'promo-1',
    userId: 'user-1',
    orderId: ORDER_ID,
    amountAppliedCents: 500,
    createdAt: new Date('2026-12-02T17:00:00Z'),
  };
}

describe('PromoRedemptionReleaseListener', () => {
  it.each<OrderState>(['canceled', 'rejected', 'payment_failed', 'dispatch_failed'])(
    'releases the redemption when the order reaches %s',
    async (status) => {
      const releaseForOrder = vi.fn().mockResolvedValue(redemption());
      const listener = new PromoRedemptionReleaseListener({ releaseForOrder });

      await listener.onOrderTransitioned(event(status));

      expect(releaseForOrder).toHaveBeenCalledWith(ORDER_ID);
    },
  );

  it.each<OrderState>(['accepted', 'delivered', 'returned_to_store'])(
    'keeps the redemption when the order reaches %s',
    async (status) => {
      const releaseForOrder = vi.fn();
      const listener = new PromoRedemptionReleaseListener({ releaseForOrder });

      await listener.onOrderTransitioned(event(status));

      expect(releaseForOrder).not.toHaveBeenCalled();
    },
  );

  it('is a no-op on replay (nothing left to release)', async () => {
    const releaseForOrder = vi.fn().mockResolvedValue(null);
    const listener = new PromoRedemptionReleaseListener({ releaseForOrder });

    await expect(listener.onOrderTransitioned(event('canceled'))).resolves.toBeUndefined();
  });

  it('logs and does not throw when the delete fails', async () => {
    const releaseForOrder = vi.fn().mockRejectedValue(new Error('db down'));
    const listener = new PromoRedemptionReleaseListener({ releaseForOrder });

    await expect(listener.onOrderTransitioned(event('canceled'))).resolves.toBeUndefined();
  });
});
