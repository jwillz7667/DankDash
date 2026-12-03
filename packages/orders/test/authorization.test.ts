import { describe, expect, it } from 'vitest';
import {
  AUTH_BY_EVENT,
  isActorRole,
  isOrderEventType,
  resolveOrderTransition,
  type LockedOrderForResolution,
} from '../src/authorization.js';
import { OrderError } from '../src/errors.js';

const ORDER_ID = 'order-1';
const base: LockedOrderForResolution = {
  status: 'awaiting_driver',
  userId: 'customer-1',
  dispensaryId: 'disp-1',
  driverId: null,
};

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof OrderError) return err.code;
    throw err;
  }
  return undefined;
}

describe('resolveOrderTransition', () => {
  it('lets the system actor fail dispatch from awaiting_driver', () => {
    expect(resolveOrderTransition(base, 'DISPATCH_FAILED', { role: 'system' }, ORDER_ID)).toBe(
      'dispatch_failed',
    );
  });

  it('refuses a driver sending a system-only event', () => {
    expect(
      codeOf(() =>
        resolveOrderTransition(base, 'DISPATCH_FAILED', { role: 'driver', userId: 'd' }, ORDER_ID),
      ),
    ).toBe('ORDER_ACTOR_FORBIDDEN');
  });

  it('only the assigned driver may send DRIVER_ARRIVED', () => {
    const locked: LockedOrderForResolution = {
      ...base,
      status: 'en_route_dropoff',
      driverId: 'driver-user-1',
    };
    expect(
      resolveOrderTransition(
        locked,
        'DRIVER_ARRIVED',
        { role: 'driver', userId: 'driver-user-1' },
        ORDER_ID,
      ),
    ).toBe('arrived_at_dropoff');
    expect(
      codeOf(() =>
        resolveOrderTransition(
          locked,
          'DRIVER_ARRIVED',
          { role: 'driver', userId: 'someone-else' },
          ORDER_ID,
        ),
      ),
    ).toBe('ORDER_ACTOR_FORBIDDEN');
  });

  it('refuses any event from a terminal state without an exit edge', () => {
    expect(
      codeOf(() =>
        resolveOrderTransition(
          { ...base, status: 'canceled' },
          'DISPATCH_QUEUE',
          { role: 'system' },
          ORDER_ID,
        ),
      ),
    ).toBe('ORDER_TERMINAL_STATE');
  });

  it('lets the documented terminal exit edge through to the machine', () => {
    expect(
      resolveOrderTransition(
        { ...base, status: 'delivered' },
        'DISPUTE_OPENED',
        { role: 'customer', userId: 'customer-1' },
        ORDER_ID,
      ),
    ).toBe('disputed');
  });

  it('surfaces the machine refusal for an illegal edge', () => {
    expect(
      codeOf(() =>
        resolveOrderTransition(
          { ...base, status: 'placed' },
          'DISPATCH_QUEUE',
          { role: 'system' },
          ORDER_ID,
        ),
      ),
    ).toBe('ORDER_INVALID_TRANSITION');
  });

  it('vendor predicates require the owning dispensary', () => {
    const locked: LockedOrderForResolution = { ...base, status: 'placed' };
    expect(
      codeOf(() =>
        resolveOrderTransition(
          locked,
          'VENDOR_ACCEPT',
          { role: 'vendor', dispensaryId: 'other' },
          ORDER_ID,
        ),
      ),
    ).toBe('ORDER_ACTOR_FORBIDDEN');
    expect(
      resolveOrderTransition(
        locked,
        'VENDOR_ACCEPT',
        { role: 'vendor', dispensaryId: 'disp-1' },
        ORDER_ID,
      ),
    ).toBe('accepted');
  });

  it('handoff accepts the owning vendor or the assigned driver', () => {
    const locked: LockedOrderForResolution = {
      ...base,
      status: 'en_route_pickup',
      driverId: 'drv',
    };
    expect(AUTH_BY_EVENT.DRIVER_PICKED_UP({ role: 'vendor', dispensaryId: 'disp-1' }, locked)).toBe(
      true,
    );
    expect(AUTH_BY_EVENT.DRIVER_PICKED_UP({ role: 'driver', userId: 'drv' }, locked)).toBe(true);
    expect(AUTH_BY_EVENT.DRIVER_PICKED_UP({ role: 'customer', userId: 'customer-1' }, locked)).toBe(
      false,
    );
  });
});

describe('guards', () => {
  it('isOrderEventType accepts only matrix keys', () => {
    expect(isOrderEventType('DISPATCH_QUEUE')).toBe(true);
    expect(isOrderEventType('order_placed')).toBe(false);
    expect(isOrderEventType(42)).toBe(false);
  });

  it('isActorRole accepts only the five roles', () => {
    expect(isActorRole('system')).toBe(true);
    expect(isActorRole('superadmin')).toBe(false);
    expect(isActorRole(undefined)).toBe(false);
  });
});

describe('customer ownership predicate', () => {
  const placed: LockedOrderForResolution = { ...base, status: 'placed' };

  it('lets the owning customer cancel their own order', () => {
    expect(
      resolveOrderTransition(
        placed,
        'CUSTOMER_CANCEL',
        { role: 'customer', userId: 'customer-1' },
        ORDER_ID,
      ),
    ).toBe('canceled');
  });

  it('refuses a different customer cancelling the order', () => {
    expect(
      codeOf(() =>
        resolveOrderTransition(
          placed,
          'CUSTOMER_CANCEL',
          { role: 'customer', userId: 'customer-2' },
          ORDER_ID,
        ),
      ),
    ).toBe('ORDER_ACTOR_FORBIDDEN');
  });
});

describe('OrderError.invariantBroken', () => {
  it('carries the invariant code, reason and details', () => {
    const err = OrderError.invariantBroken('holder unset', { orderId: ORDER_ID });
    expect(err.code).toBe('ORDER_INVARIANT_BROKEN');
    expect(err.message).toBe('holder unset');
    expect(err.details).toEqual({ orderId: ORDER_ID });
  });

  it('defaults details to an empty object', () => {
    expect(OrderError.invariantBroken('no details').details).toEqual({});
  });
});
