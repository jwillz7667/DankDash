import { OrderError } from '@dankdash/orders';
import { describe, expect, it } from 'vitest';
import { OrderTransitionedEvent } from './order-transition.events.js';
import { VendorOrderCancelService } from './vendor-order-cancel.service.js';
import type {
  DeferredTransitionResult,
  OrderTransitionService,
  TransitionRequest,
} from './order-transition.service.js';
import type {
  Database,
  DispatchOffersRepository,
  OrderInventoryRestorationsRepository,
  OrderStatus,
} from '@dankdash/db';

const ORDER_ID = '01935f3d-0000-7000-8000-000000002001';
const DISPENSARY_ID = '01935f3d-0000-7000-8000-000000002010';
const USER_ID = '01935f3d-0000-7000-8000-000000002020';
const NOW = new Date('2026-05-15T20:30:00.000Z');

const FAKE_DB = {
  transaction: <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(FAKE_DB),
} as unknown as Database;

function makeRig(fail: Error | null = null): {
  service: VendorOrderCancelService;
  steps: string[];
  requests: TransitionRequest[];
  emitted: OrderTransitionedEvent[];
} {
  const steps: string[] = [];
  const requests: TransitionRequest[] = [];
  const emitted: OrderTransitionedEvent[] = [];
  const transitions = {
    transitionWithinTx: (req: TransitionRequest): Promise<DeferredTransitionResult> => {
      steps.push('transition');
      requests.push(req);
      if (fail !== null) return Promise.reject(fail);
      return Promise.resolve({
        result: {
          orderId: req.orderId,
          fromStatus: 'awaiting_driver',
          toStatus: 'canceled',
          occurredAt: NOW,
        },
        deferredEvent: new OrderTransitionedEvent({
          orderId: req.orderId,
          eventId: '01935f3d-0000-7000-8000-00000000c001',
          fromStatus: 'awaiting_driver',
          toStatus: 'canceled',
          event: req.event,
          actor: req.actor,
          occurredAt: NOW,
        }),
      });
    },
    emitDeferred: (event: OrderTransitionedEvent): void => {
      steps.push('emit');
      emitted.push(event);
    },
  };
  const dispatchOffers = {
    expireAllActiveForOrder: (orderId: string, now: Date): Promise<number> => {
      steps.push(`expire:${orderId}:${now.toISOString()}`);
      return Promise.resolve(1);
    },
  };
  const inventory = {
    restoreForOrder: (orderId: string, toStatus: OrderStatus): Promise<boolean> => {
      steps.push(`restore:${orderId}:${toStatus}`);
      return Promise.resolve(true);
    },
  };
  const service = new VendorOrderCancelService(
    FAKE_DB,
    () => ({
      dispatchOffers: dispatchOffers as unknown as DispatchOffersRepository,
      inventory: inventory as unknown as OrderInventoryRestorationsRepository,
    }),
    transitions as unknown as OrderTransitionService,
  );
  return { service, steps, requests, emitted };
}

describe('VendorOrderCancelService.cancel', () => {
  it('fires STORE_CANCEL, expires live offers, restocks, then emits after the tx', async () => {
    const rig = makeRig();

    const result = await rig.service.cancel(
      { userId: USER_ID, dispensaryId: DISPENSARY_ID },
      ORDER_ID,
      'customer called to cancel',
      NOW,
    );

    expect(result).toEqual({
      orderId: ORDER_ID,
      fromStatus: 'awaiting_driver',
      toStatus: 'canceled',
      occurredAt: NOW,
    });
    expect(rig.requests).toEqual([
      {
        orderId: ORDER_ID,
        event: 'STORE_CANCEL',
        actor: { userId: USER_ID, role: 'vendor', dispensaryId: DISPENSARY_ID },
        reason: 'customer called to cancel',
        payload: { reason: 'customer called to cancel' },
        patch: { canceledBy: USER_ID, cancelReason: 'customer called to cancel' },
      },
    ]);
    expect(rig.steps).toEqual([
      'transition',
      `expire:${ORDER_ID}:${NOW.toISOString()}`,
      `restore:${ORDER_ID}:canceled`,
      'emit',
    ]);
  });

  it('a refused transition restocks nothing and emits nothing', async () => {
    const rig = makeRig(OrderError.invalidTransition('driver_assigned', 'STORE_CANCEL'));

    await expect(
      rig.service.cancel({ userId: USER_ID, dispensaryId: DISPENSARY_ID }, ORDER_ID, 'x', NOW),
    ).rejects.toMatchObject({ code: 'ORDER_INVALID_TRANSITION' });
    expect(rig.steps).toEqual(['transition']);
    expect(rig.emitted).toHaveLength(0);
  });
});
