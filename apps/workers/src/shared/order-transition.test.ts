import { type LockedOrderSnapshot, type Order, type TransitionResolver } from '@dankdash/db';
import { OrderError } from '@dankdash/orders';
import { describe, expect, it, vi } from 'vitest';
import { transitionOrderFromWorker, workerTransitionResolver } from './order-transition.js';

const locked = (overrides: Partial<LockedOrderSnapshot> = {}): LockedOrderSnapshot => ({
  id: 'order-1',
  status: 'awaiting_driver',
  userId: 'customer-1',
  dispensaryId: 'disp-1',
  driverId: null,
  ...overrides,
});

describe('workerTransitionResolver', () => {
  it('resolves a system DISPATCH_FAILED and carries reason + payload', () => {
    const resolve = workerTransitionResolver({
      orderId: 'order-1',
      event: 'DISPATCH_FAILED',
      actor: { role: 'system' },
      reason: 'dispatch failed: budget_exhausted',
      payload: { reason: 'budget_exhausted' },
    });

    expect(resolve(locked())).toEqual({
      toStatus: 'dispatch_failed',
      eventType: 'DISPATCH_FAILED',
      actorUserId: undefined,
      actorRole: 'system',
      actorDispensaryId: undefined,
      payload: { reason: 'budget_exhausted' },
      reason: 'dispatch failed: budget_exhausted',
    });
  });

  it('applies the shared authz matrix: a driver cannot send a system event', () => {
    const resolve = workerTransitionResolver({
      orderId: 'order-1',
      event: 'DISPATCH_FAILED',
      actor: { role: 'driver', userId: 'drv' },
    });
    expect(() => resolve(locked())).toThrow(OrderError);
  });

  it('refuses DRIVER_ARRIVED when the order was reassigned before the lock', () => {
    const resolve = workerTransitionResolver({
      orderId: 'order-1',
      event: 'DRIVER_ARRIVED',
      actor: { role: 'driver', userId: 'driver-user-old' },
    });
    let code: string | undefined;
    try {
      resolve(locked({ status: 'en_route_dropoff', driverId: 'driver-user-new' }));
    } catch (err) {
      if (err instanceof OrderError) code = err.code;
    }
    expect(code).toBe('ORDER_ACTOR_FORBIDDEN');
  });

  it('refuses an edge the machine does not have from the locked status', () => {
    const resolve = workerTransitionResolver({
      orderId: 'order-1',
      event: 'DISPATCH_QUEUE',
      actor: { role: 'system' },
    });
    expect(() => resolve(locked({ status: 'canceled' }))).toThrow(OrderError);
  });
});

describe('transitionOrderFromWorker', () => {
  it('routes through applyTransition with the worker resolver', async () => {
    const order = { id: 'order-1', status: 'awaiting_driver' } as Order;
    const applyTransition = vi.fn((_id: string, resolve: TransitionResolver) => {
      const decision = resolve(locked({ status: 'ready_for_pickup' }));
      return Promise.resolve({ ...order, status: decision.toStatus });
    });

    const result = await transitionOrderFromWorker(
      { applyTransition } as unknown as Parameters<typeof transitionOrderFromWorker>[0],
      { orderId: 'order-1', event: 'DISPATCH_QUEUE', actor: { role: 'system' } },
    );

    expect(applyTransition).toHaveBeenCalledWith('order-1', expect.any(Function));
    expect(result.status).toBe('awaiting_driver');
  });
});
