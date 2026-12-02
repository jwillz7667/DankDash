/**
 * Unit tests for runScheduledReleaseJob — the tick that un-parks due
 * scheduled orders (`ready_for_pickup → awaiting_driver`).
 *
 * The transition itself is exercised by the state-machine + repository
 * suites; these tests pin the wiring:
 *
 *   - the due set comes from `listScheduledReadyDue(now + lead)`
 *   - each due order is released through `applyTransition`, and the resolver
 *     it hands over resolves `DISPATCH_QUEUE` off the locked snapshot
 *   - a locked row that already moved past `ready_for_pickup` (concurrent
 *     transition) surfaces as `skipped`, not a released/errored order
 *   - a genuine DB fault surfaces as `errors` and never aborts the batch
 *
 * No real DB, no real clock — both injected. Fakes stay narrow so the
 * typecheck carries most of the verification.
 */
import { type Logger } from '@dankdash/config';
import { type Order, type OrdersRepository, type TransitionResolver } from '@dankdash/db';
import { SCHEDULED_DISPATCH_LEAD_MS } from '@dankdash/orders';
import { RepositoryError } from '@dankdash/types';
import { describe, expect, it, vi } from 'vitest';
import { ASAP_READY_STALE_AFTER_MS, runScheduledReleaseJob } from './scheduled-release.job.js';

const NOW = new Date('2026-05-19T18:00:00.000Z');
const SCHEDULED_FOR = new Date(NOW.getTime() + 10 * 60 * 1000);

interface NoopLogger {
  child: () => NoopLogger;
  debug: () => void;
  info: () => void;
  warn: () => void;
  error: () => void;
}

function makeLogger(): Logger {
  const logger: NoopLogger = {
    child: (): NoopLogger => logger,
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };
  return logger as unknown as Logger;
}

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'order-1',
    shortCode: 'ABC123',
    userId: 'user-1',
    dispensaryId: 'disp-1',
    driverId: null,
    deliveryAddressId: 'addr-1',
    status: 'ready_for_pickup',
    statusChangedAt: NOW,
    subtotalCents: 5000,
    cannabisTaxCents: 500,
    salesTaxCents: 100,
    deliveryFeeCents: 800,
    driverTipCents: 200,
    discountCents: 0,
    promoCodeId: null,
    discountFundedBy: null,
    totalCents: 6600,
    complianceCheckPayload: {},
    deliveryAddressSnapshot: {},
    scheduledFor: SCHEDULED_FOR,
    placedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    paymentFailedAt: null,
    acceptedAt: null,
    rejectedAt: null,
    preppingAt: null,
    preparedAt: null,
    awaitingDriverAt: null,
    dispatchFailedAt: null,
    driverAssignedAt: null,
    enRoutePickupAt: null,
    pickedUpAt: null,
    enRouteDropoffAt: null,
    arrivedAtDropoffAt: null,
    idScanPendingAt: null,
    deliveredAt: null,
    returnedToStoreAt: null,
    canceledAt: null,
    canceledBy: null,
    cancelReason: null,
    disputedAt: null,
    deliveryIdScanRef: null,
    deliveryIdScanPassed: null,
    deliveryIdScanAt: null,
    customerRating: null,
    customerReview: null,
    dispensaryRating: null,
    driverRating: null,
    ratedAt: null,
    createdAt: new Date(NOW.getTime() - 90 * 60 * 1000),
    updatedAt: NOW,
    ...overrides,
  };
}

interface Fakes {
  readonly orders: OrdersRepository;
  readonly listScheduledReadyDue: ReturnType<typeof vi.fn>;
  readonly listAsapReadyStale: ReturnType<typeof vi.fn>;
  readonly applyTransition: ReturnType<typeof vi.fn>;
}

/**
 * `lockedStatus` is the status the fake `applyTransition` reports on the
 * locked snapshot it hands the resolver — `ready_for_pickup` for the happy
 * path, anything else to simulate a concurrent transition winning the race.
 */
function makeFakes(args: {
  due?: readonly Order[];
  asapStale?: readonly Order[];
  lockedStatus?: Order['status'];
  applyTransitionImpl?: (orderId: string, resolver: TransitionResolver) => Promise<Order>;
}): Fakes {
  const listScheduledReadyDue = vi.fn().mockResolvedValue(args.due ?? []);
  const listAsapReadyStale = vi.fn().mockResolvedValue(args.asapStale ?? []);
  const applyTransition =
    args.applyTransitionImpl !== undefined
      ? vi.fn(args.applyTransitionImpl)
      : vi.fn(
          (orderId: string, resolver: TransitionResolver): Promise<Order> =>
            Promise.resolve().then(() => {
              const decision = resolver({
                id: orderId,
                status: args.lockedStatus ?? 'ready_for_pickup',
                userId: 'user-1',
                dispensaryId: 'disp-1',
                driverId: null,
              });
              return makeOrder({ id: orderId, status: decision.toStatus });
            }),
        );
  const orders = {
    listScheduledReadyDue,
    listAsapReadyStale,
    applyTransition,
  } as unknown as OrdersRepository;
  return { orders, listScheduledReadyDue, listAsapReadyStale, applyTransition };
}

describe('runScheduledReleaseJob', () => {
  it('queries the due set with now + dispatch lead', async () => {
    const fakes = makeFakes({ due: [] });

    await runScheduledReleaseJob({
      now: NOW,
      deps: { orders: fakes.orders, logger: makeLogger() },
    });

    expect(fakes.listScheduledReadyDue).toHaveBeenCalledWith(
      new Date(NOW.getTime() + SCHEDULED_DISPATCH_LEAD_MS),
    );
  });

  it('releases every due order to awaiting_driver via DISPATCH_QUEUE', async () => {
    const due = [
      makeOrder({ id: 'order-1' }),
      makeOrder({ id: 'order-2' }),
      makeOrder({ id: 'order-3' }),
    ];
    const fakes = makeFakes({ due });

    const summary = await runScheduledReleaseJob({
      now: NOW,
      deps: { orders: fakes.orders, logger: makeLogger() },
    });

    expect(summary).toEqual({
      considered: 3,
      asapConsidered: 0,
      released: 3,
      skipped: 0,
      errors: 0,
    });
    expect(fakes.applyTransition).toHaveBeenCalledTimes(3);

    const [, resolver] = fakes.applyTransition.mock.calls[0] as [string, TransitionResolver];
    const decision = resolver({
      id: 'order-1',
      status: 'ready_for_pickup',
      userId: 'user-1',
      dispensaryId: 'disp-1',
      driverId: null,
    });
    expect(decision.eventType).toBe('DISPATCH_QUEUE');
    expect(decision.actorRole).toBe('system');
    expect(decision.toStatus).toBe('awaiting_driver');
  });

  it('skips an order whose locked row already left ready_for_pickup', async () => {
    // A concurrent store-cancel / API auto-dispatch won the race: the locked
    // snapshot is no longer `ready_for_pickup`, so the resolver throws
    // ORDER_INVALID_TRANSITION and the job counts the order as skipped.
    const fakes = makeFakes({
      due: [makeOrder({ id: 'order-1' })],
      lockedStatus: 'awaiting_driver',
    });

    const summary = await runScheduledReleaseJob({
      now: NOW,
      deps: { orders: fakes.orders, logger: makeLogger() },
    });

    expect(summary).toEqual({
      considered: 1,
      asapConsidered: 0,
      released: 0,
      skipped: 1,
      errors: 0,
    });
  });

  it('counts a DB fault as an error without aborting the rest of the batch', async () => {
    const applyTransition = vi
      .fn()
      .mockRejectedValueOnce(new RepositoryError('orders.applyTransition: connection reset'))
      .mockImplementation(
        (orderId: string, resolver: TransitionResolver): Promise<Order> =>
          Promise.resolve().then(() => {
            const decision = resolver({
              id: orderId,
              status: 'ready_for_pickup',
              userId: 'user-1',
              dispensaryId: 'disp-1',
              driverId: null,
            });
            return makeOrder({ id: orderId, status: decision.toStatus });
          }),
      );
    const fakes = makeFakes({
      due: [makeOrder({ id: 'order-1' }), makeOrder({ id: 'order-2' })],
      applyTransitionImpl: applyTransition as unknown as (
        orderId: string,
        resolver: TransitionResolver,
      ) => Promise<Order>,
    });

    const summary = await runScheduledReleaseJob({
      now: NOW,
      deps: { orders: fakes.orders, logger: makeLogger() },
    });

    expect(summary).toEqual({
      considered: 2,
      asapConsidered: 0,
      released: 1,
      skipped: 0,
      errors: 1,
    });
  });

  it('re-queues ASAP orders stuck in ready_for_pickup past the grace period (audit M-16)', async () => {
    const stuck = makeOrder({ id: 'asap-1', scheduledFor: null });
    const fakes = makeFakes({ asapStale: [stuck] });

    const summary = await runScheduledReleaseJob({
      now: NOW,
      deps: { orders: fakes.orders, logger: makeLogger() },
    });

    expect(fakes.listAsapReadyStale).toHaveBeenCalledWith(
      new Date(NOW.getTime() - ASAP_READY_STALE_AFTER_MS),
    );
    expect(summary).toEqual({
      considered: 0,
      asapConsidered: 1,
      released: 1,
      skipped: 0,
      errors: 0,
    });
    const [orderId, resolver] = fakes.applyTransition.mock.calls[0] as [string, TransitionResolver];
    expect(orderId).toBe('asap-1');
    const decision = resolver({
      id: 'asap-1',
      status: 'ready_for_pickup',
      userId: 'user-1',
      dispensaryId: 'disp-1',
      driverId: null,
    });
    expect(decision).toMatchObject({
      toStatus: 'awaiting_driver',
      eventType: 'DISPATCH_QUEUE',
      actorRole: 'system',
      payload: { trigger: 'asap_ready_sweep' },
    });
  });
});
